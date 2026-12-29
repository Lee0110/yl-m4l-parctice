'use strict';

// 新版浮窗 UI 的 Node VM 模拟测试：直接读取 src/core/view-model.js + src/ui/practice-ui.js 在内存拼装，
// 不依赖 build/ui.bundle.js，也不运行构建脚本。假 mgraphics 记录全部绘制调用，假 outlet 记录命令。
// 只证明接口/布局/命令/状态机可运行；真实 Max v8ui 的像素与字体仍需 Live 实机验收。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const VM_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'view-model.js'), 'utf8');
const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'practice-ui.js'), 'utf8');
const TOP = 48;

function makeGraphics(size, opts) {
  opts = opts || {};
  const g = {
    size: (size || [1120, 780]).slice(),
    autofill: 1,
    relative_coords: 1,
    initCalls: 0,
    redraws: 0,
    measureCalls: 0,
    texts: [],
    draws: [],
    ops: [],
    fills: [],
    strokes: [],
    _src: [0, 0, 0, 1],
    _lw: 1,
    _px: 0,
    _py: 0,
    _rect: [0, 0, 0, 0],
    _path: null,
    _fs: 12,
    init() { this.initCalls++; },
    select_font_face(face) { this.face = face; },
    set_font_size(n) { this._fs = n; },
    text_measure(s) { this.measureCalls++; return [String(s).length * this._fs * 0.62, this._fs]; },
    set_source_rgba(r, gc, b, a) { this._src = [r, gc, b, a]; },
    set_line_width(lw) { this._lw = lw; },
    rectangle(x, y, w, h) { this._rect = [x, y, w, h]; this._path = null; },
    fill() {
      const color = this._src.slice();
      if (this._path && this._path.length > 1) {
        this.ops.push({ op: 'polyfill', points: this._path.slice(), color });
      } else {
        const op = { op: 'fill', x: this._rect[0], y: this._rect[1], w: this._rect[2], h: this._rect[3], color };
        this.ops.push(op);
        this.fills.push(op);
      }
      this._path = null;
    },
    stroke() {
      const color = this._src.slice();
      if (this._path && this._path.length > 1) {
        this.ops.push({ op: 'line', points: this._path.slice(), color, lw: this._lw });
      } else {
        const op = { op: 'stroke', x: this._rect[0], y: this._rect[1], w: this._rect[2], h: this._rect[3], color, lw: this._lw };
        this.ops.push(op);
        this.strokes.push(op);
      }
      this._path = null;
    },
    move_to(x, y) { this._px = x; this._py = y; this._path = [[x, y]]; },
    show_text(s) {
      const op = { op: 'text', s: String(s), x: this._px, y: this._py, fs: this._fs, color: this._src.slice() };
      this.ops.push(op);
      this.draws.push(op);
      this.texts.push(op.s);
    },
    redraw() { this.redraws++; },
  };
  if (!opts.noPath) {
    g.line_to = function (x, y) {
      this._px = x; this._py = y;
      if (!this._path) this._path = [];
      this._path.push([x, y]);
    };
  }
  if (opts.nativeGradient) {
    // 模拟“宿主可能存在”的可选渐变 API；默认并非真机已验证能力。
    g.pattern_create_linear = function () {
      if (opts.gradientThrows) throw new Error('gradient unsupported');
      return { stops: [] };
    };
    g.pattern_add_color_stop_rgba = function (p, off, r, gc, b, a) { p.stops.push([off, r, gc, b, a]); };
    g.set_source = function (p) { this._pattern = p; };
  }
  return g;
}

function loadUi(size, graphicsOptions, os) {
  const g = makeGraphics(size, graphicsOptions);
  const out = [];
  const clock = { now: 1000 };
  const context = {
    max: { os: os || 'macintosh' },
    mgraphics: g,
    outlet: (...args) => { out.push(args); },
    Date: { now: () => clock.now },
    Math, JSON, Number, String, Array, Object, isFinite, parseFloat, parseInt, Boolean, RegExp,
  };
  vm.createContext(context);
  vm.runInContext(VM_SRC + '\n' + UI_SRC, context, { filename: 'practice-ui.sources.js' });
  return { context, g, out, clock };
}

function baseSnap(over) {
  return Object.assign({
    seq: 1, t: 1000, beat: 4, bpm: 120, playing: 1, loop: 0, loopStart: 0, loopEnd: 0,
    scoreVersion: 3, winId: 1, playingTrackName: 'Piano', handMode: 'both',
    demoOn: 0, demoArmed: 0, accompanyOn: 0, feedbackOn: 1, previewBeats: 8, displayMode: 'hands',
    hitMs: 40, earlyLateMs: 150, calibrationMs: 0,
    livePitches: [], sustains: [], onsets: [], feedbackEpoch: 1,
    route: { state: 'active', message: '' },
    status: { code: 'ok', text: '', action: 'none' },
    chart: { total: 3, visible: 3 }, hiddenUnsplit: 0,
  }, over || {});
}

function baseWin(over) {
  return Object.assign({
    id: 1, version: 3, occurrences: [
      ['t1', 't1', 60, 4, 5, 'left', 90, 0, 0],
      ['t2', 't2', 64, 5, 7, 'right', 90, 0, 0],
      ['t3', 't3', 67, 6, 6.5, 'unsplit', 80, 0, 0],
    ],
    loopActive: false, loopInfo: null, loopMarkers: [],
  }, over || {});
}

function baseTracks() {
  return [
    { key: '11', index: 0, name: 'Piano', role: 'none', isPlayingTrack: 1, pending: 0, missing: 0 },
    { key: '12', index: 1, name: 'LH', role: 'left', isPlayingTrack: 0, pending: 0, missing: 0 },
    { key: '13', index: 2, name: 'RH', role: 'right', isPlayingTrack: 0, pending: 0, missing: 0 },
    { key: '14', index: 3, name: 'UN', role: 'none', isPlayingTrack: 0, pending: 0, missing: 0 },
  ];
}

function feed(context, s) { context.ylsnap(JSON.stringify(s)); }
function feedWin(context, w) { context.ylwin(JSON.stringify(w)); }
function feedTracks(context, tracks, pendingCount) {
  context.yltracks(JSON.stringify({ tracks: tracks, pendingCount: pendingCount || 0 }));
}
function cmds(out) { return out.filter(m => m[0] === 0 && m[1] === 'cmd').map(m => m.slice(2)); }
function clearOut(out) { out.length = 0; }
function clearTexts(h) {
  h.g.texts = []; h.g.draws = []; h.g.ops = []; h.g.fills = []; h.g.strokes = [];
}
function clickCenter(h, r) {
  assert.ok(r, '要点击的热区不存在');
  h.context.onclick(r.x + r.w / 2, r.y + r.h / 2, 0);
}
function hit(h, pred) { return h.context.hitRegions.find(pred); }
function isSet(r, key, val) { return r.action === 'set' && r.a === key && (val === undefined || r.b === val); }
function regionSet(h, key, val) { return hit(h, r => isSet(r, key, val)); }
function clickSet(h, key, val) {
  const r = regionSet(h, key, val);
  assert.ok(r, '找不到 set ' + key + '=' + val);
  clickCenter(h, r);
}

function setup(size, snapOver, winOver, trackList) {
  const h = loadUi(size);
  h.clock.now = 1000;
  feed(h.context, baseSnap(snapOver));
  feedWin(h.context, baseWin(winOver));
  if (trackList !== undefined) feedTracks(h.context, trackList, 0);
  clearTexts(h);
  h.context.paint();
  return h;
}

function hexRgb(hex) {
  return [((hex >> 16) & 255) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255];
}
function nearRGB(c, hex, tol) {
  const r = hexRgb(hex);
  const t = tol === undefined ? 0.012 : tol;
  return Math.abs(c[0] - r[0]) <= t && Math.abs(c[1] - r[1]) <= t && Math.abs(c[2] - r[2]) <= t;
}
function nearAlpha(c, a, tol) {
  return Math.abs(c[3] - a) <= (tol === undefined ? 0.03 : tol);
}
function anyColor(h, hex, opts) {
  opts = opts || {};
  for (const o of h.g.ops) {
    if (!o.color || !nearRGB(o.color, hex, opts.tol)) continue;
    if (opts.alpha !== undefined && !nearAlpha(o.color, opts.alpha, opts.alphaTol)) continue;
    if (opts.alphaMin !== undefined && o.color[3] < opts.alphaMin) continue;
    if (opts.alphaMax !== undefined && o.color[3] > opts.alphaMax) continue;
    if (opts.yMin !== undefined || opts.yMax !== undefined) {
      const lo = opts.yMin === undefined ? -Infinity : opts.yMin;
      const hi = opts.yMax === undefined ? Infinity : opts.yMax;
      if (o.points) {
        if (!o.points.some(p => p[1] >= lo && p[1] <= hi)) continue;
      } else {
        if (o.y + o.h < lo || o.y > hi) continue;
      }
    }
    return true;
  }
  return false;
}

function assertHitsValid(h, W, H, label) {
  const regs = h.context.hitRegions;
  assert.ok(Array.isArray(regs), label + ': hitRegions 应为数组');
  for (const r of regs) {
    assert.ok(r.x >= -1e-6 && r.y >= -1e-6 && r.x + r.w <= W + 1e-6 && r.y + r.h <= H + 1e-6,
      label + ': 热区越界 ' + JSON.stringify(r));
    assert.ok(r.w >= 28 - 1e-6 && r.h >= 28 - 1e-6, label + ': 热区小于 28x28 ' + JSON.stringify(r));
  }
  for (let i = 0; i < regs.length; i++) {
    for (let j = i + 1; j < regs.length; j++) {
      const a = regs[i], b = regs[j];
      const overlapW = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const overlapH = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      assert.equal(overlapW > 0.01 && overlapH > 0.01, false,
        label + ': 热区重叠 ' + JSON.stringify(a) + ' / ' + JSON.stringify(b));
    }
  }
}

test('初始化与协议：加载即 uiHello；无快照不崩；uiAck 只在 paint 后随 seq 变化发一次；停绘 >1s 再补 uiHello；坏消息容错', () => {
  const h = loadUi();
  const { context, g, out, clock } = h;
  assert.equal(g.initCalls, 1);
  assert.equal(g.autofill, 0);
  assert.equal(g.relative_coords, 0);
  assert.deepEqual(cmds(out), [['uiHello']]);

  context.paint(); // 无快照
  assert.equal(context.hitRegions.length, 0);
  assert.ok(g.texts.includes('正在等待 Live 数据…'));
  assert.equal(g.redraws >= 0, true);
  assert.equal(cmds(out).filter(c => c[0] === 'uiHello').length, 2, '首帧再报到一次，确保核心开始监听');
  assert.equal(cmds(out).filter(c => c[0] === 'uiAck').length, 0);

  const before = g.redraws;
  feed(context, baseSnap({ seq: 5 }));
  assert.ok(g.redraws > before, '收到 ylsnap 应立即 redraw');
  assert.equal(cmds(out).filter(c => c[0] === 'uiAck').length, 0, 'ack 必须等 paint 真正执行');
  context.paint();
  assert.deepEqual(cmds(out).filter(c => c[0] === 'uiAck'), [['uiAck', 5]]);
  context.paint();
  assert.deepEqual(cmds(out).filter(c => c[0] === 'uiAck'), [['uiAck', 5]], '同一 seq 不重复 ack');
  assert.equal(cmds(out).filter(c => c[0] === 'uiHello').length, 2, '连续绘制不重复报到');
  feed(context, baseSnap({ seq: 6 }));
  context.paint();
  assert.deepEqual(cmds(out).filter(c => c[0] === 'uiAck'), [['uiAck', 5], ['uiAck', 6]]);

  clock.now = 3000;
  context.paint();
  assert.equal(cmds(out).filter(c => c[0] === 'uiHello').length, 3, '停绘超过租约后下次绘制补发 uiHello');
  clock.now = 3010;
  context.paint();
  assert.equal(cmds(out).filter(c => c[0] === 'uiHello').length, 3);

  // 坏 JSON 不崩、不覆盖已有快照
  context.ylsnap('{坏 JSON');
  context.ylwin('not-json');
  context.yltracks('[1,');
  context.yldiag('oops');
  context.paint();
  assert.ok(context.uiLastView);
  assert.equal(context.snap.seq, 6);

  // 缺字段快照使用安全默认
  context.ylsnap(JSON.stringify({ seq: 7 }));
  context.paint();
  assert.equal(context.snap.seq, 7);
  assert.equal(context.snap.handMode, 'both');
  assert.equal(context.snap.previewBeats, 8);
  assert.equal(context.snap.feedbackOn, true);
  assert.equal(cmds(out).filter(c => c[0] === 'uiAck').pop()[1], 7);
  // paint 不发送业务命令
  assert.equal(cmds(out).some(c => ['set', 'panic', 'applyRoles', 'settingsOpen', 'diag', 'retry'].includes(c[0])), false);
});

test('宿主只改变浮窗尺寸，画布自动铺满，停播可缩放，关窗停查，重开恢复', () => {
  const h = loadUi();
  const { context: ui, g } = h;
  const wind = { visible: true, size: [1120, 780] };
  ui.patcher = { wind };
  let tick = null;
  let writes = 0;
  ui.Task = class {
    constructor(fn, owner) { this.run = fn.bind(owner); }
    repeat() { assert.equal(tick, null); tick = this.run; }
    cancel() { tick = null; }
  };
  ui.box = { setboxattr(name, rect) {
    assert.equal(name, 'rect');
    assert.deepEqual(Array.from(rect), [0, 0, ...wind.size]);
    writes++;
    g.size = rect.slice(2);
    ui.onresize(...g.size);
  } };
  feedWin(ui, baseWin());
  for (const keyboardSize of [49, 61, 88]) {
    feed(ui, baseSnap({ keyboardSize, playing: 0, livePitches: [60] }));
    ui.paint();
    assert.equal(typeof tick, 'function');
    for (const [W,H] of [[1157,917], [1920,1080], [1920,540], [480,720], [760,520], [1120,780]]) {
      wind.size = [W,H];
      const before = writes;
      tick();
      assert.equal(writes, before + 1);
      assert.equal(ui.hitRegions.length, 0);
      ui.paint();
      const v = ui.uiLastView;
      assert.equal(v.keyboard.width, W);
      assert.equal(v.keyboard.y + v.keyboard.height, H);
      assert.equal(v.keyboard.keyboardSize, keyboardSize);
      assert.equal(v.waterfall.top, TOP);
      assert.equal(v.waterfall.keyboardY, v.keyboard.y);
      assert.equal(v.blocks[0].centerX, v.keyboard.keysByPitch[60].centerX);
      assert.ok(v.liveSet[60]);
      assertHitsValid(h, W, H, 'resize');
      const redraws = g.redraws;
      tick();
      assert.equal(writes, before + 1);
      assert.equal(g.redraws, redraws);
    }
  }
  const count = writes;
  wind.size = [0, 0];
  tick();
  assert.equal(writes, count);
  wind.visible = false;
  tick();
  assert.equal(tick, null);
  wind.visible = true;
  wind.size = [1294, 913];
  ui.paint();
  tick();
  ui.paint();
  assert.equal(ui.uiLastView.keyboard.width, 1294);
  const attrs = [];
  ui.box.setboxattr = name => attrs.push(name);
  wind.size = [1200, 850];
  for (let i = 0; i < 30; i++) { h.clock.now += 33; tick(); }
  assert.deepEqual(attrs, ['rect', 'patching_rect', 'presentation_rect']);
  ui.notifydeleted();
  assert.equal(tick, null);
});

test('极小浮窗等比重排不留边，命中坐标同步缩放，放大后恢复普通坐标', () => {
  const h = loadUi();
  const { context: ui, g } = h;
  let scale = 1, depth = 0;
  g.save = () => { depth++; };
  g.restore = () => { depth--; };
  g.scale = (x, y) => { assert.equal(x, y); scale = x; };
  feed(ui, baseSnap({ keyboardSize: 88, playing: 0 }));
  for (const [w, hgt] of [[300, 460], [700, 220], [240, 170], [1280, 820]]) {
    scale = 1;
    g.size = [w, hgt];
    ui.onresize(w, hgt);
    ui.paint();
    assert.equal(depth, 0);
    const kb = ui.uiLastView.keyboard;
    assert.ok(Math.abs(kb.width * scale - w) < 1e-6);
    assert.ok(Math.abs((kb.y + kb.height) * scale - hgt) < 1e-6);
    const click = r => ui.onclick((r.x + r.w / 2) * scale, (r.y + r.h / 2) * scale, 1);
    click(hit(h, r => r.action === 'settingsToggle'));
    ui.paint();
    assert.equal(ui.settingsOpen, true);
    assertHitsValid(h, w / scale, hgt / scale, 'small');
    click(hit(h, r => r.action === 'cancelSettings'));
    assert.equal(ui.settingsOpen, false);
  }
});

test('三档窗口布局：顶栏 44–52、键盘 14%、判定线 80%、49 键；热区在界内、不重叠、≥28×28；窄窗规则', () => {
  const cases = [[760, 520, true], [1120, 780, false], [1400, 900, false]];
  let prevKeyboard = null;
  for (const [W, H, compact] of cases) {
    const h = setup([W, H]);
    const { context, g } = h;
    const layout = context.uiLayout;
    assert.ok(layout && layout.topH >= 44 && layout.topH <= 52);
    assertHitsValid(h, W, H, W + 'x' + H);
    const labels = layout.topbarButtons.map(b => b.label);
    for (const must of ['双手', '左手', '右手', '示范', '设置', '急停']) {
      assert.ok(labels.includes(must), W + ' 缺少顶栏按钮 ' + must);
    }
    const accBtn = layout.topbarButtons.find(b => b.label === '伴弹');
    assert.equal(accBtn, undefined, '双手模式隐藏不可用的伴弹');
    assert.equal(hit(h, r => isSet(r, 'accompanyOn')), undefined, '双手模式伴弹无热区');
    if (compact) {
      assert.equal(labels.some(l => /^\d+ 拍$/.test(l)), false, '窄窗预览移入设置');
    } else {
      assert.ok(regionSet(h, 'previewBeats', 16), '宽窗顶栏有预览按钮');
    }
    for (const r of context.hitRegions) assert.ok(r.y + r.h <= layout.topH + 0.01, '顶栏热区应都在顶栏内');

    const v = context.uiLastView;
    assert.ok(v);
    const contentH = H - TOP;
    const kb = Math.round(contentH * 0.14);
    assert.equal(v.keyboardHeight, kb);
    assert.equal(v.keyboardY, H - kb);
    assert.ok(Math.abs(v.judgementY - (TOP + (H - kb - TOP) * 0.8)) < 1e-6);
    assert.ok(Math.abs(v.waterfall.pixelsPerBeat - (v.judgementY - TOP) / 8) < 1e-6);
    assert.equal(v.keyboard.totalWhites, 29);
    assert.equal(v.keyboard.totalBlacks, 20);
    for (const n of ['C2', 'C3', 'C4', 'C5', 'C6']) assert.ok(g.texts.includes(n), '缺少键名 ' + n);
    const lineOps = g.fills.filter(o => nearRGB(o.color, 0x46FFCA, 0.004) && Math.abs(o.h - 2) < 0.01
      && Math.abs(o.w - W) < 0.01 && Math.abs(o.y - (v.judgementY - 1)) < 0.01);
    assert.ok(lineOps.length >= 1, '判定线应为宽 W 的 2px 薄荷实线');
    if (prevKeyboard) assert.notEqual(v.keyboard, prevKeyboard, '不同尺寸键盘几何应重建');
    prevKeyboard = v.keyboard;
  }
});

test('Windows 空谱入口与设置选中态在连续重绘后可见，弹奏轨不画禁用角色', () => {
  const h = loadUi([1120, 780], {}, 'windows');
  const { context, g } = h;
  const rounded = [];
  g.rectangle_rounded = function (...args) { rounded.push(args); this.rectangle(...args); };
  feed(context, baseSnap({ status: { code: 'no_tracks', action: 'settings' } }));
  feedTracks(context, baseTracks().slice(0, 2));
  context.paint();
  assert.equal(g.face, 'Microsoft YaHei');
  assert.equal(regionSet(h, 'demoOn', 1), undefined);
  const btn = hit(h, r => r.action === 'statusBtn');
  for (let i = 0; i < 2; i++) {
    clearTexts(h);
    context.paint();
    const at = g.ops.findIndex(o => o.op === 'fill' && o.x === btn.x && o.y === btn.y);
    assert.ok(at > g.ops.findIndex(o => o.op === 'fill' && o.w === 1120));
    assert.ok(rounded.some(r => r[0] === btn.x && r[4] === btn.h));
  }
  clickCenter(h, btn);
  context.paint();
  clearTexts(h);
  context.paint();
  assert.ok(g.texts.includes('弹奏轨'));
  assert.equal(g.texts.filter(t => t === '不参与').length, 1);
  assert.ok(!g.texts.includes('▼'));
  const role = hit(h, r => r.action === 'roleSelect' && r.b === 'left');
  assert.ok(g.fills.some(o => o.x === role.x && o.y === role.y && nearRGB(o.color, 0x22443F)));
});

test('顶栏交互：手部三选一高亮、示范开关、伴弹仅单手可用、预览循环、急停、右键/空白忽略', () => {
  const h = setup([1120, 780]);
  const { context, out } = h;
  clearOut(out);
  clickSet(h, 'handMode', 'leftOnly');
  assert.deepEqual(cmds(out), [['set', 'handMode', 'leftOnly']]);
  clearOut(out);
  clickSet(h, 'demoOn', 1);
  assert.deepEqual(cmds(out), [['set', 'demoOn', 1]]);
  clearOut(out);
  clickSet(h, 'previewBeats', 16);
  assert.deepEqual(cmds(out), [['set', 'previewBeats', 16]]);
  clearOut(out);
  clickCenter(h, hit(h, r => r.action === 'panic'));
  assert.deepEqual(cmds(out), [['panic']]);

  clearOut(out);
  const panicRegion = hit(h, r => r.action === 'panic');
  context.onclick(panicRegion.x + 4, panicRegion.y + 4, 2);
  context.onclick(200, 600, 0); // 演奏区空白
  assert.equal(cmds(out).length, 0, '右键与空白处不发送命令');

  feed(context, baseSnap({ seq: 2, handMode: 'leftOnly', accompanyOn: 0, demoOn: 0, previewBeats: 16, demoArmed: 0 }));
  context.paint();
  const acc = regionSet(h, 'accompanyOn', 1);
  assert.ok(acc && acc.label === '右手伴弹');
  const layout = context.uiLayout;
  assert.equal(layout.topbarButtons.find(b => b.label === '右手伴弹').enabled, true);
  assert.equal(layout.topbarButtons.find(b => b.label === '左手').active, true);
  assert.equal(layout.topbarButtons.find(b => b.label === '双手').active, false);
  assert.ok(regionSet(h, 'previewBeats', 4), '预览 16 拍后循环到 4 拍');
  clearOut(out);
  clickCenter(h, acc);
  assert.deepEqual(cmds(out), [['set', 'accompanyOn', 1]]);
  clearOut(out);
  clickSet(h, 'handMode', 'rightOnly');
  assert.deepEqual(cmds(out), [['set', 'handMode', 'rightOnly']]);

  // 窄窗 760：伴弹缩写为「伴弹」，预览移入设置；手部/示范/急停仍一次点击
  const n = setup([760, 520], { handMode: 'rightOnly', accompanyOn: 1 });
  assert.ok(regionSet(n, 'accompanyOn', 0) && regionSet(n, 'accompanyOn', 0).label === '伴弹');
  assert.equal(regionSet(n, 'previewBeats'), undefined);
  clearOut(n.out);
  clickSet(n, 'handMode', 'both');
  assert.deepEqual(cmds(n.out), [['set', 'handMode', 'both']]);
  // 设置里仍可选 4/8/16 拍预览
  clickCenter(n, hit(n, r => r.action === 'settingsToggle'));
  n.context.paint();
  assert.ok(regionSet(n, 'previewBeats', 8));
  clickSet(n, 'previewBeats', 4);
  assert.deepEqual(cmds(n.out).pop(), ['set', 'previewBeats', 4]);
});

test('状态与空态：仅规定短消息+有效动作；隐藏未分手/无输入/停播不提示；未知状态可回退 text/action', () => {
  function withStatus(status, over) {
    return setup([1120, 780], Object.assign({ status: status }, over || {}));
  }
  // 初次无谱：仅「选择谱面轨」
  let h = withStatus({ code: 'no_tracks', text: '旧的长文案不应显示', action: 'settings' });
  assert.ok(h.g.texts.includes('选择谱面轨'));
  assert.equal(h.g.texts.some(t => t.indexOf('旧的长文案') >= 0), false);
  let btn = hit(h, r => r.action === 'statusBtn');
  assert.ok(btn && btn.a === 'settings');
  clearOut(h.out);
  clickCenter(h, btn);
  assert.equal(h.context.settingsOpen, true);
  assert.ok(cmds(h.out).some(c => c[0] === 'settingsOpen' && c[1] === 1));

  // 空轨
  h = withStatus({ code: 'no_targets', text: '', action: 'settings' });
  assert.ok(h.g.texts.includes('谱面为空'));
  assert.ok(h.g.texts.includes('选轨'));
  btn = hit(h, r => r.action === 'statusBtn');
  assert.ok(btn && btn.a === 'settings');
  clearOut(h.out);
  clickCenter(h, btn);
  assert.ok(cmds(h.out).some(c => c[0] === 'settingsOpen' && c[1] === 1));

  // 单手缺谱
  h = withStatus({ code: 'missing_left', text: '', action: 'settings' });
  assert.ok(h.g.texts.includes('缺少左手谱'));
  assert.ok(h.g.texts.includes('选轨'));
  h = withStatus({ code: 'missing_right', text: '', action: 'settings' });
  assert.ok(h.g.texts.includes('缺少右手谱'));
  assert.ok(h.g.texts.includes('选轨'));

  // 身份不明 / 弹奏轨被设成谱面轨：确认谱面轨
  h = withStatus({ code: 'track_issue', text: '', action: 'confirm' });
  btn = hit(h, r => r.action === 'statusBtn');
  assert.ok(btn && btn.label === '确认谱面轨' && btn.a === 'settings');
  h = withStatus({ code: 'playing_track_role', text: '', action: 'settings' });
  assert.ok(h.g.texts.includes('弹奏轨不能作为谱面轨'));
  assert.ok(h.g.texts.includes('选轨'));

  // 同步暂停：重试走 cmd retry，不打开设置
  h = withStatus({ code: 'snapshot_suspended', text: '', action: 'retry' });
  assert.ok(h.g.texts.includes('同步暂停'));
  assert.ok(h.g.texts.includes('重试'));
  btn = hit(h, r => r.action === 'statusBtn');
  assert.ok(btn && btn.a === 'retry');
  clearOut(h.out);
  clickCenter(h, btn);
  assert.deepEqual(cmds(h.out), [['retry']]);
  assert.equal(h.context.settingsOpen, false);

  // 常态类状态不提示
  for (const code of ['ok', 'hidden_unsplit', 'no_input', 'stopped']) {
    h = withStatus({ code: code, text: '不该显示的长文案', action: 'none' });
    assert.equal(h.context.hitRegions.some(r => r.action === 'statusBtn'), false, code + ' 不应有状态按钮');
    for (const bad of ['选择谱面轨', '谱面为空', '选轨', '缺少', '同步暂停', '确认谱面轨', '不该显示的长文案']) {
      assert.equal(h.g.texts.some(t => t.indexOf(bad) >= 0), false, code + ' 不应显示 ' + bad);
    }
  }

  // 未知状态：显示 text + action 按钮
  h = withStatus({ code: 'custom_failure', text: '读取轨失败', action: 'retry' });
  assert.ok(h.g.texts.includes('读取轨失败'));
  btn = hit(h, r => r.action === 'statusBtn');
  assert.ok(btn && btn.label === '重试' && btn.a === 'retry');
  clearOut(h.out);
  clickCenter(h, btn);
  assert.deepEqual(cmds(h.out), [['retry']]);
  // action none：只有消息没有按钮
  h = withStatus({ code: 'custom_note', text: '请稍候', action: 'none' });
  assert.ok(h.g.texts.includes('请稍候'));
  assert.equal(hit(h, r => r.action === 'statusBtn'), undefined);
});

test('常态无说明文字/状态横幅/诊断数据/目标计数', () => {
  const h = setup([1120, 780]);
  const texts = h.g.texts;
  for (const bad of ['等待 Live', '诊断', 'LOM', '目标', '播放中', '已停止', '循环 开', '循环 关', '示范 开', '反馈 开', '状态']) {
    assert.equal(texts.some(t => t.indexOf(bad) >= 0), false, '常态不应出现 ' + bad);
  }
  assert.ok(texts.includes('L') && texts.includes('R'));
  assert.equal(h.context.hitRegions.some(r => r.action === 'statusBtn'), false);
  assert.equal(h.context.uiLayout.statusView, null);
});

test('设置页角色：原位覆盖、完成一次提交整组角色、取消保留配置、弹奏轨禁选、当前角色高亮', () => {
  const h = setup([1120, 780], {}, {}, baseTracks());
  const { context, out, g } = h;
  clearOut(out);
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  assert.equal(context.settingsOpen, true);
  assert.deepEqual(cmds(out), [['settingsOpen', 1]]);
  clearOut(out);
  context.paint();
  assertHitsValid(h, 1120, 780, 'settings');
  assert.ok(hit(h, r => r.action === 'panic'), '设置打开时急停仍可点');
  assert.ok(hit(h, r => isSet(r, 'handMode', 'leftOnly')), '设置打开时手部仍可切换');
  assert.ok(hit(h, r => r.action === 'applyRoles'));
  assert.ok(hit(h, r => r.action === 'cancelSettings'));
  // 轨道名/轨序/角色
  for (const n of ['Piano', 'LH', 'RH', 'UN', '轨1', '轨2', '弹奏轨']) assert.ok(g.texts.includes(n), '设置缺少 ' + n);
  assert.equal(hit(h, r => r.action === 'roleSelect' && r.a === '11'), undefined, '弹奏轨禁选');
  assert.ok(hit(h, r => r.action === 'trackSelect' && r.a === '11'), '弹奏轨仍可查看全名');
  // 当前角色高亮：LH 初始 left
  const lhLeft = hit(h, r => r.action === 'roleSelect' && r.a === '12' && r.b === 'left');
  assert.ok(lhLeft);
  // 改草稿不立即发送命令
  const lhRight = hit(h, r => r.action === 'roleSelect' && r.a === '12' && r.b === 'right');
  clickCenter(h, lhRight);
  assert.equal(cmds(out).length, 0, '改草稿不应立即发送 applyRoles');
  assert.equal(context.settingsDraft['12'], 'right');
  context.paint();
  // 完成：一次提交整组角色后关闭
  clickCenter(h, hit(h, r => r.action === 'applyRoles'));
  const sent = cmds(out);
  const apply = sent.find(c => c[0] === 'applyRoles');
  assert.ok(apply, '应发送 applyRoles');
  assert.deepEqual(JSON.parse(apply[1]), [
    { key: '11', role: 'none' }, { key: '12', role: 'right' }, { key: '13', role: 'right' }, { key: '14', role: 'none' },
  ]);
  assert.deepEqual(sent[sent.length - 1], ['settingsOpen', 0]);
  assert.equal(context.settingsOpen, false);
  context.paint();
  assert.equal(hit(h, r => r.action === 'applyRoles'), undefined);
  assert.equal(hit(h, r => r.action === 'cancelSettings'), undefined);

  // 取消：保留上次提交的配置
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  context.paint();
  clickCenter(h, hit(h, r => r.action === 'roleSelect' && r.a === '13' && r.b === 'none'));
  context.paint();
  clearOut(out);
  clickCenter(h, hit(h, r => r.action === 'cancelSettings'));
  assert.equal(cmds(out).some(c => c[0] === 'applyRoles'), false);
  assert.deepEqual(cmds(out)[cmds(out).length - 1], ['settingsOpen', 0]);
  context.paint();
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  context.paint();
  assert.equal(context.settingsDraft['13'], 'right', '取消后应回到已提交角色');
  assert.equal(context.settingsDraft['12'], 'right', '完成后的角色在快照回包前也应保留');
});

test('设置控件：显示/预览/反馈/校准/命中/早晚/诊断；边界不发送非法值；关闭清理诊断', () => {
  const h = setup([1120, 780], {}, {}, baseTracks());
  const { context, out, g } = h;
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  context.paint();
  clearOut(out);
  clickSet(h, 'displayMode', 'notes');
  assert.deepEqual(cmds(out), [['set', 'displayMode', 'notes']]);
  clearOut(out);
  clickSet(h, 'previewBeats', 16);
  assert.deepEqual(cmds(out), [['set', 'previewBeats', 16]]);
  clearOut(out);
  clickSet(h, 'feedbackOn', 0);
  assert.deepEqual(cmds(out), [['set', 'feedbackOn', 0]]);

  // 校准步进 ±10，边界 ±200 不出现越界热区
  clearOut(out);
  clickSet(h, 'calibrationMs', 10);
  assert.deepEqual(cmds(out), [['set', 'calibrationMs', 10]]);
  clearOut(out);
  clickSet(h, 'calibrationMs', -10);
  assert.deepEqual(cmds(out), [['set', 'calibrationMs', -10]]);
  feed(context, baseSnap({ seq: 2, calibrationMs: 200 }));
  context.paint();
  assert.equal(regionSet(h, 'calibrationMs', 210), undefined);
  assert.ok(regionSet(h, 'calibrationMs', 190));
  feed(context, baseSnap({ seq: 3, calibrationMs: -200 }));
  context.paint();
  assert.equal(regionSet(h, 'calibrationMs', -210), undefined);
  assert.ok(regionSet(h, 'calibrationMs', -190));

  // 命中 ±40 / 早晚 ±150 步进
  feed(context, baseSnap({ seq: 4, hitMs: 40, earlyLateMs: 150, calibrationMs: 0 }));
  context.paint();
  assert.ok(regionSet(h, 'hitMs', 45) && regionSet(h, 'hitMs', 35));
  assert.ok(regionSet(h, 'earlyLateMs', 160) && regionSet(h, 'earlyLateMs', 140));
  clearOut(out);
  clickSet(h, 'hitMs', 45);
  assert.deepEqual(cmds(out), [['set', 'hitMs', 45]]);
  clearOut(out);
  clickSet(h, 'earlyLateMs', 140);
  assert.deepEqual(cmds(out), [['set', 'earlyLateMs', 140]]);
  // 命中不得大于早晚
  feed(context, baseSnap({ seq: 5, hitMs: 145, earlyLateMs: 150 }));
  context.paint();
  assert.ok(regionSet(h, 'hitMs', 150), '命中 145 可升到 150');
  assert.equal(hit(h, r => isSet(r, 'hitMs') && r.b > 150), undefined);
  // 早晚不得小于命中
  feed(context, baseSnap({ seq: 6, hitMs: 40, earlyLateMs: 40 }));
  context.paint();
  assert.ok(regionSet(h, 'earlyLateMs', 50));
  assert.equal(regionSet(h, 'earlyLateMs', 30), undefined, '早晚不能压到命中以下');
  assert.ok(regionSet(h, 'hitMs', 35));
  assert.equal(regionSet(h, 'hitMs', 45), undefined, '命中不能超过早晚');
  assert.ok(g.texts.includes('总是偏晚，调大校准值'), '校准提示只在设置里');

  // 诊断折叠：展开才发 diag 1，收起发 diag 0，数据只在展开时可见
  clearOut(out);
  clickCenter(h, hit(h, r => r.action === 'diagToggle'));
  assert.deepEqual(cmds(out), [['diag', 1]]);
  assert.equal(context.diagOpen, true);
  context.paint();
  assert.ok(g.texts.includes('等待诊断数据…'));
  clearTexts(h);
  context.yldiag(JSON.stringify({ lines: ['LOM 读数 12 ms', 'tick 均 5.0'] }));
  context.paint();
  assert.ok(g.texts.includes('LOM 读数 12 ms'));
  assert.ok(g.texts.includes('tick 均 5.0'));
  clearOut(out);
  clickCenter(h, hit(h, r => r.action === 'diagToggle'));
  assert.deepEqual(cmds(out), [['diag', 0]]);
  assert.equal(context.diagOpen, false);
  clearTexts(h);
  context.paint();
  assert.equal(g.texts.includes('LOM 读数 12 ms'), false, '诊断收起后不再绘制');
  // 再展开后直接关闭设置：先 diag 0，再 settingsOpen 0
  clickCenter(h, hit(h, r => r.action === 'diagToggle'));
  context.paint();
  clearOut(out);
  clickCenter(h, hit(h, r => r.action === 'cancelSettings'));
  const cc = cmds(out);
  assert.ok(cc.some(c => c[0] === 'diag' && c[1] === 0));
  assert.ok(cc.some(c => c[0] === 'settingsOpen' && c[1] === 0));
  assert.equal(context.diagOpen, false);
  assert.equal(context.uiDiagData, null);
});

test('逐键反馈：三键快速松开仍各自显示 hit/early/late；620+320ms 淡出与 340ms 扩散环；同键覆盖；权威移除；反馈关闭只留实按', () => {
  const h = loadUi([1120, 780]);
  const { context, g, clock } = h;
  clock.now = 1000;
  feed(context, baseSnap({
    seq: 1, livePitches: [], onsets: [
      { seq: 1, pitch: 60, kind: 'hit', accent: 0, targetKey: 't1' },
      { seq: 2, pitch: 64, kind: 'early', accent: 1, targetKey: 't2' },
      { seq: 3, pitch: 67, kind: 'late', accent: 1, targetKey: 't3' },
    ],
  }));
  feedWin(context, baseWin());
  clearTexts(h);
  clock.now = 1050; // 距首次出现 50ms
  context.paint();
  const fb = context.uiLastFeedback;
  assert.equal(fb.symbols.length, 3);
  assert.deepEqual(Array.from(fb.symbols, s => s.pitch), [60, 64, 67]);
  assert.deepEqual(Array.from(fb.symbols, s => s.kind), ['hit', 'early', 'late']);
  for (const s of fb.symbols) {
    assert.ok(s.age >= 49 && s.age <= 51);
    assert.ok(s.opacity > 0.99);
    assert.ok(s.flash > 0);
  }
  assert.ok(fb.symbols[0].ring, '命中应有扩散环');
  assert.equal(fb.symbols[1].ring, null);
  assert.equal(fb.symbols[2].ring, null);
  // 三键都没有实按（同帧松开），但三个符号都在键面区域画出来了
  assert.equal(context.uiLastView.liveSet[60], undefined);
  assert.equal(context.uiLastView.liveSet[64], undefined);
  assert.equal(context.uiLastView.liveSet[67], undefined);
  const kbY = context.uiLastView.keyboardY;
  assert.ok(anyColor(h, 0x46FFCA, { yMin: kbY }), 'hit 符号/环应画在键面或判定线');
  assert.ok(anyColor(h, 0x66DEFF, { yMin: kbY }), 'early 应画青色符号');
  assert.ok(anyColor(h, 0xFFBA67, { yMin: kbY }), 'late 应画暖色符号');
  // 键名/音块标签仍在
  assert.ok(g.texts.includes('L') && g.texts.includes('R'));

  // 连续帧（模拟核心播放中每 ~100–200ms 推送当前仍应显示的同一组 onset，避免 hello 重置）
  const keepOnsets = [
    { seq: 1, pitch: 60, kind: 'hit', accent: 0, targetKey: 't1' },
    { seq: 2, pitch: 64, kind: 'early', accent: 1, targetKey: 't2' },
    { seq: 3, pitch: 67, kind: 'late', accent: 1, targetKey: 't3' },
  ];
  let fseq = 1;
  for (const step of [1250, 1450, 1650]) {
    fseq++;
    clock.now = step;
    feed(context, baseSnap({ seq: fseq, t: step, onsets: keepOnsets }));
    context.paint();
  }
  clock.now = 1700;
  feed(context, baseSnap({ seq: ++fseq, t: 1700, onsets: keepOnsets }));
  context.paint();
  const faded = context.uiLastFeedback;
  assert.equal(faded.symbols.length, 3);
  for (const s of faded.symbols) {
    assert.equal(s.phase, 'fade');
    assert.ok(Math.abs(s.opacity - 0.75) < 1e-6);
    assert.equal(s.ring, null);
    assert.equal(s.flash, 0);
  }
  // 900ms 仍在淡出末尾；1000ms：超过 620+320 不再绘制（即便尚未收到新快照）
  clock.now = 1900;
  context.paint();
  assert.equal(context.uiLastFeedback.symbols.length, 3);
  assert.ok(Math.abs(context.uiLastFeedback.symbols[0].opacity - 0.125) < 1e-6);
  clock.now = 2000;
  context.paint();
  assert.equal(context.uiLastFeedback.symbols.length, 0);

  // 权威列表清空：旧符号立即消失
  feed(context, baseSnap({ seq: 2, t: 2000, onsets: [] }));
  context.paint();
  assert.equal(Object.keys(context.uiOnsets).length, 0);
  assert.equal(context.uiLastFeedback.symbols.length, 0);

  // 同键新判定覆盖旧符号（同一列表内按 seq）
  feed(context, baseSnap({
    seq: 3, t: 2100, onsets: [
      { seq: 10, pitch: 60, kind: 'hit', targetKey: 't1' },
      { seq: 11, pitch: 60, kind: 'late', accent: 1, targetKey: 't2' },
    ],
  }));
  clock.now = 2150;
  context.paint();
  assert.equal(context.uiLastFeedback.symbols.length, 1);
  assert.equal(context.uiLastFeedback.symbols[0].kind, 'late');
  assert.equal(context.uiLastFeedback.symbols[0].pitch, 60);

  // 新快照列表里没有该键：立即移除旧符号
  feed(context, baseSnap({ seq: 4, t: 2160, onsets: [] }));
  clock.now = 2160;
  context.paint();
  assert.equal(context.uiLastFeedback.symbols.length, 0);

  // 同键新 seq 重新计时；同 seq 跨快照保留首次时间
  clock.now = 2200;
  feed(context, baseSnap({ seq: 5, t: 2200, onsets: [{ seq: 21, pitch: 60, kind: 'hit', targetKey: 't1' }] }));
  clock.now = 2210;
  context.paint();
  assert.ok(context.uiLastFeedback.symbols[0].opacity > 0.99);
  // 连续帧保持同一事件（同 seq 无事件 t，跨快照沿用首次出现时间）
  for (const step of [2400, 2600, 2800]) {
    clock.now = step;
    feed(context, baseSnap({ seq: ++fseq, t: step, onsets: [{ seq: 21, pitch: 60, kind: 'hit', targetKey: 't1' }] }));
    context.paint();
  }
  clock.now = 2900; // 距首次 700ms（不是距最新快照）
  feed(context, baseSnap({ seq: ++fseq, t: 2900, onsets: [{ seq: 21, pitch: 60, kind: 'hit', targetKey: 't1' }] }));
  context.paint();
  assert.ok(Math.abs(context.uiLastFeedback.symbols[0].opacity - 0.75) < 1e-6, '同 seq 跨快照保留首次时间');
  feed(context, baseSnap({ seq: ++fseq, t: 2900, onsets: [{ seq: 22, pitch: 60, kind: 'hit', targetKey: 't1' }] }));
  clock.now = 2950;
  context.paint();
  assert.ok(context.uiLastFeedback.symbols[0].opacity > 0.99, '新 seq 重置计时');

  // 反馈关闭：立即清掉所有光效/符号/光束，但实按薄荷填充与谱面/目标框保留
  feed(context, baseSnap({
    seq: ++fseq, t: 3000, feedbackOn: 0, feedbackEpoch: 1, livePitches: [60],
    onsets: [{ seq: 30, pitch: 60, kind: 'hit', targetKey: 't1' }],
    sustains: [{ key: 'sA', targetId: 't1', pitch: 60, role: 'left', onsetBeat: 4, endBeat: 5 }],
  }));
  clock.now = 3000;
  clearTexts(h);
  context.paint();
  assert.equal(context.uiLastFeedback.symbols.length, 0);
  assert.equal(context.uiLastFeedback.trails.length, 0);
  assert.equal(context.uiLastView.sustainBeams.length, 0);
  assert.equal(context.uiLastView.blocks.some(b => b.sustain), false);
  assert.equal(context.uiLastView.blocks.length, 3, '反馈关闭不影响谱面音块');
  assert.ok(Object.keys(context.uiLastView.targetRoles).length > 0, '目标键框仍在');
  assert.equal(context.uiLastView.liveSet[60], true, '实按仍在');
  assert.ok(anyColor(h, 0x91D6BC, { yMin: kbY }), '实按薄荷填充仍绘制');
  assert.equal(anyColor(h, 0x66DEFF, { yMin: kbY + 1 }), false, '反馈关闭后不再画早晚符号');
  assert.equal(anyColor(h, 0xFFBA67, { yMin: kbY + 1 }), false);
  // 重新打开反馈：旧事件不会复活
  feed(context, baseSnap({ seq: ++fseq, t: 3060, feedbackOn: 1, feedbackEpoch: 1, livePitches: [] }));
  clock.now = 3060;
  context.paint();
  assert.equal(context.uiLastFeedback.symbols.length, 0);
  assert.equal(context.uiLastFeedback.trails.length, 0);
});

test('持续重合与余光：白边/窄光束只标当前 target；松开后 520ms 余光不串下一个同音；epoch 变化清旧提示', () => {
  const occurrences = [
    ['tA', 'tA', 60, 2, 6, 'left', 80, 0, 0],
    ['tB', 'tB', 60, 7, 8, 'left', 80, 0, 0],
    ['tC', 'tC', 64, 4, 9, 'right', 80, 0, 0],
    ['tD', 'tD@r1', 67, 11, 13, 'right', 80, 1, 1],
  ];
  const h = loadUi([1120, 780]);
  const { context, g, clock } = h;
  clock.now = 1000;
  const sustains = [
    { key: 'sA', targetId: 'tA', pitch: 60, role: 'left', onsetBeat: 2, endBeat: 6 },
    { key: 'sC', targetId: 'tC', pitch: 64, role: 'right', onsetBeat: 4, endBeat: 9 },
    { key: 'sD', targetId: 'tD', pitch: 67, role: 'right', onsetBeat: 11, endBeat: 13 },
  ];
  feed(context, baseSnap({ seq: 1, t: 1000, beat: 5, livePitches: [60, 64], sustains: sustains }));
  feedWin(context, baseWin({ occurrences: occurrences }));
  clearTexts(h);
  context.paint();
  let view = context.uiLastView;
  assert.equal(view.sustainBeams.length, 3);
  const byId = {};
  for (const b of view.blocks) byId[b.id] = b;
  assert.equal(byId.tA.sustain, true);
  assert.equal(byId.tB.sustain, false);
  assert.equal(byId.tC.sustain, true);
  assert.equal(byId.tD.sustain, true, '循环副本按 base targetId 匹配');
  const kbY = view.keyboardY;
  // 白边（剩余时值部分）画在白/浅色描边里
  assert.ok(g.strokes.some(o => o.color[0] > 0.95 && o.color[1] > 0.95 && o.color[2] > 0.95 && o.color[3] > 0.8),
    '持续重合音块应有白色描边');
  // 键面到判定线的窄光束
  const beamX = view.keyboard.keysByPitch[60].centerX;
  assert.ok(g.fills.some(o => nearRGB(o.color, 0x5AB0FF, 0.14) && Math.abs((o.x + o.w / 2) - beamX) < 2 && o.y + o.h <= kbY + 0.01 && o.h > 20),
    '应画出同键中心到判定线的光束');

  // 松开 A：下一份快照 A 的 sustain 消失，开始 520ms 余光
  const stillOn = [
    { key: 'sC', targetId: 'tC', pitch: 64, role: 'right', onsetBeat: 4, endBeat: 9 },
    { key: 'sD', targetId: 'tD', pitch: 67, role: 'right', onsetBeat: 11, endBeat: 13 },
  ];
  feed(context, baseSnap({ seq: 2, t: 1100, beat: 5.2, livePitches: [64], sustains: stillOn }));
  clock.now = 1100;
  context.paint();
  assert.equal(context.uiLastFeedback.trails.length, 1);
  assert.equal(context.uiLastFeedback.trails[0].key, 'sA');
  view = context.uiLastView;
  const byId2 = {};
  for (const b of view.blocks) byId2[b.id] = b;
  assert.equal(byId2.tA.sustain, false);
  assert.equal(byId2.tA.trailKey, 'sA');
  assert.equal(byId2.tB.trailAlpha, 0, '余光不能点亮下一个同音');
  assert.equal(byId2.tB.trailKey, '');
  assert.equal(byId2.tB.sustain, false);
  assert.ok(Math.abs(byId2.tA.trailAlpha - 1) < 1e-6);
  assert.equal(view.trailBeams.length, 1);
  assert.equal(view.sustainBeams.length, 2);

  // 连续帧（1200/1360/1500/1600/1620，间隔 <250ms 且快照 t 间隔 <400ms）：余光自然衰减，不触发 hello 重置
  let fseq = 2;
  let fbeat = 5.2;
  for (const step of [1200, 1360]) {
    fseq++;
    fbeat += 0.02;
    clock.now = step;
    feed(context, baseSnap({ seq: fseq, t: step, beat: fbeat, livePitches: [64], sustains: stillOn }));
    context.paint();
  }
  // 1360ms（距松手 260ms）：余光半衰，tB 仍不亮
  view = context.uiLastView;
  assert.equal(context.uiLastFeedback.trails.length, 1);
  assert.ok(Math.abs(context.uiLastFeedback.trails[0].alpha - 0.5) < 1e-6);
  const tA2 = view.blocks.find(b => b.id === 'tA');
  const tB2 = view.blocks.find(b => b.id === 'tB');
  assert.ok(Math.abs(tA2.trailAlpha - 0.5) < 1e-6);
  assert.equal(tB2.trailAlpha, 0);

  // 520ms 后余光结束（保持连续帧到 1620）
  for (const step of [1500, 1600, 1620]) {
    fseq++;
    fbeat += 0.02;
    clock.now = step;
    feed(context, baseSnap({ seq: fseq, t: step, beat: fbeat, livePitches: [64], sustains: stillOn }));
    context.paint();
  }
  context.paint();
  assert.equal(context.uiLastFeedback.trails.length, 0);
  view = context.uiLastView;
  assert.equal(view.trailBeams.length, 0);
  assert.equal(view.blocks.find(b => b.id === 'tA').trailAlpha, 0);

  // feedbackEpoch 变化：旧 sustain 失效也不产生余光
  feed(context, baseSnap({ seq: ++fseq, t: 1700, beat: 5.5, livePitches: [], sustains: [], feedbackEpoch: 2 }));
  clock.now = 1700;
  context.paint();
  assert.equal(context.uiLastFeedback.trails.length, 0);
  view = context.uiLastView;
  assert.equal(view.sustainBeams.length, 0);
  assert.equal(view.trailBeams.length, 0);
  assert.equal(view.blocks.find(b => b.id === 'tC').trailAlpha, 0, 'epoch 失效不生成余光');

  // 新 epoch 的 sustain 正常显示；反馈关闭时只保留实按
  feed(context, baseSnap({
    seq: ++fseq, t: 1800, beat: 5.6, livePitches: [64], feedbackEpoch: 2,
    sustains: [{ key: 'sC', targetId: 'tC', pitch: 64, role: 'right', onsetBeat: 4, endBeat: 9 }],
  }));
  clock.now = 1800;
  context.paint();
  assert.equal(context.uiLastView.sustainBeams.length, 1);
  feed(context, baseSnap({
    seq: ++fseq, t: 1850, feedbackOn: 0, beat: 5.6, livePitches: [64], feedbackEpoch: 2,
    sustains: [{ key: 'sC', targetId: 'tC', pitch: 64, role: 'right', onsetBeat: 4, endBeat: 9 }],
  }));
  clock.now = 1850;
  context.paint();
  assert.equal(context.uiLastView.sustainBeams.length, 0);
  assert.equal(context.uiLastView.blocks.some(b => b.sustain), false);
  assert.equal(context.uiLastView.liveSet[64], true);
});

test('视觉绘制：角色色/标签最后画/经过区变暗/循环紫色虚线两次明度/双色分段键框/实按薄荷', () => {
  const h = setup([1400, 900], {
    beat: 4, previewBeats: 16, playing: 1, t: 1000, loop: 1, loopStart: 0, loopEnd: 8, livePitches: [60],
  }, {
    occurrences: [
      ['fL', 'fL', 60, 5, 6, 'left', 90, 0, 0],
      ['fR', 'fR', 60, 5, 6, 'right', 90, 0, 0],
      ['fU', 'fU', 67, 5, 6, 'unsplit', 80, 0, 0],
      ['pass', 'pass', 64, 2.5, 3.5, 'left', 80, 0, 0],
      ['offLow', 'offLow', 35, 5, 6, 'left', 80, 0, 0],
      ['offLow2', 'offLow2', 34, 5, 6, 'left', 80, 0, 0],
      ['offHigh', 'offHigh', 85, 5, 6, 'right', 80, 0, 0],
      ['offHigh2', 'offHigh2', 86, 5, 6, 'right', 80, 0, 0],
    ],
    loopActive: true,
    loopMarkers: [{ beat: 8, nextBeat: 0, round: 0 }, { beat: 16, nextBeat: 8, round: 1 }],
  });
  const { context, g } = h;
  const view = context.uiLastView;
  const byId = {};
  for (const b of view.blocks) byId[b.id] = b;
  assert.ok(byId.fL && byId.fR && byId.fU && byId.pass);
  assert.equal(byId.fL.glyph, 'L');
  assert.equal(byId.fR.glyph, 'R');
  assert.equal(byId.fU.glyph, '');
  assert.equal(byId.fL.labelVisible, true);
  assert.equal(byId.fR.labelVisible, true);
  assert.equal(byId.fU.labelVisible, false);
  assert.equal(byId.pass.passedOnly, true);
  assert.equal(byId.pass.labelVisible, false);
  assert.deepEqual(Array.from(view.targetRoles[60]), ['left', 'right']);
  assert.deepEqual(Array.from(view.targetRoles[67]), ['unsplit']);
  assert.equal(view.targetRoles[64], undefined, '过去音不留目标键框');
  assert.equal(view.loopMarkers.length, 2);
  assert.equal(view.loopMarkers[0].showLabel, true);
  assert.equal(view.loopMarkers[1].showLabel, false);
  assert.equal(view.loopMarkers[0].dim, false);
  assert.equal(view.loopMarkers[1].dim, true);

  // 网格：小节线比拍线强
  assert.ok(view.beats.some(b => b.isBar && b.beat === 8));
  assert.ok(view.beats.some(b => !b.isBar && b.beat === 5));
  assert.ok(g.fills.some(o => nearRGB(o.color, 0x4A5560) && Math.abs(o.h - 2) < 0.01), '小节线应为 2px 强调线');
  assert.ok(g.fills.some(o => nearRGB(o.color, 0x2C343C) && Math.abs(o.h - 1) < 0.01), '拍线应为 1px 细线');

  // 音块角色色：未来部分/经过部分
  const kbY = view.keyboardY;
  const jy = view.judgementY;
  // 未来音块为“原色略提亮 → 略压暗”的渐变；顶部条使用提亮后的角色色
  assert.ok(anyColor(h, 0x74BCFF, { yMin: TOP, yMax: jy, tol: 0.02 }), '左手蓝色音块');
  assert.ok(anyColor(h, 0xF2B274, { yMin: TOP, yMax: jy, tol: 0.02 }), '右手橙色音块');
  assert.ok(anyColor(h, 0xB8BFC9, { yMin: TOP, yMax: jy, tol: 0.02 }), '未分手灰色音块');
  // 经过区过去音块：线下变暗的左手色（alpha≈0.58）
  assert.ok(anyColor(h, 0x5AB0FF, { yMin: jy, yMax: kbY, alpha: 0.58, alphaTol: 0.04 }), '经过区应有变暗的过去音块');
  // 经过区阴影 gradient 覆盖在音块之上
  let passBlockIdx = -1;
  for (let i = 0; i < g.ops.length; i++) {
    const o = g.ops[i];
    if (o.op === 'fill' && nearRGB(o.color, 0x5AB0FF) && Math.abs(o.color[3] - 0.58) < 0.04 && o.y >= jy) { passBlockIdx = i; break; }
  }
  assert.ok(passBlockIdx >= 0);
  let overlayIdx = -1;
  for (let i = passBlockIdx + 1; i < g.ops.length; i++) {
    const o = g.ops[i];
    if (o.op === 'fill' && nearRGB(o.color, 0x101823) && o.color[3] > 0.03 && o.color[3] < 0.72 && o.y >= jy) { overlayIdx = i; break; }
  }
  assert.ok(overlayIdx > passBlockIdx, '经过区阴影应压在音块之上并向键面渐隐');

  // 循环紫色虚线：两轮不同明度，只铺一次字
  assert.ok(g.fills.some(o => nearRGB(o.color, 0xC59BF0) && nearAlpha(o.color, 0.9, 0.02) && o.w <= 6.01), '首轮循环虚线');
  assert.ok(g.fills.some(o => nearRGB(o.color, 0xC59BF0) && nearAlpha(o.color, 0.42, 0.02) && o.w <= 6.01), '后续轮次循环虚线更暗');
  assert.equal(g.texts.filter(t => t === '循环').length, 1, '折返只铺一次字');

  // 键盘：实按薄荷填充 + 双色分段键框（同一键 60 同时有左右手目标）
  assert.ok(anyColor(h, 0x91D6BC, { yMin: kbY }), '实按填充应为薄荷色');
  const leftFrame = g.fills.some(o => nearRGB(o.color, 0x5AB0FF) && o.y >= kbY && o.w > 0.5 && o.h > 0.5);
  const rightFrame = g.fills.some(o => nearRGB(o.color, 0xF0A35A) && o.y >= kbY && o.w > 0.5 && o.h > 0.5);
  assert.ok(leftFrame, '键 60 目标框应有蓝色分段');
  assert.ok(rightFrame, '键 60 目标框应有橙色分段');
  // 未分手键 67 灰色框
  assert.ok(g.fills.some(o => nearRGB(o.color, 0xAAB3BF) && o.y >= kbY && o.w > 0.5 && o.h > 0.5), '键 67 目标框应为灰色');

  // 越界提示：两端最近音名 + 额外数量，且不覆盖判定线符号区
  assert.ok(g.texts.includes('↓ B1 低于 C2 +1'), '低于 C2 的越界提示');
  assert.ok(g.texts.includes('↑ C#6 高于 C6 +1'), '高于 C6 的越界提示');
  const hintOp = g.ops.find(o => o.op === 'text' && o.s.indexOf('↓ B1 低于 C2') === 0);
  assert.ok(hintOp && hintOp.y < jy && hintOp.y > jy - 40, '越界提示位于判定线上方近处，不压符号');

  // 标签最后画：音块 L/R 文本在判定线/键盘/小节线之后
  const idxL = g.ops.findIndex(o => o.op === 'text' && o.s === 'L');
  const idxR = g.ops.findIndex(o => o.op === 'text' && o.s === 'R');
  const idxC6 = g.ops.findIndex(o => o.op === 'text' && o.s === 'C6');
  const idxLine = g.ops.findIndex(o => o.op === 'fill' && nearRGB(o.color, 0x46FFCA, 0.004) && Math.abs(o.h - 2) < 0.01 && o.w > 100);
  assert.ok(idxL > idxC6 && idxR > idxC6, '音块标签应在键盘之后绘制');
  assert.ok(idxL > idxLine && idxR > idxLine, '音块标签应在判定线之后绘制');
  // 标签坐标在判定线上方（剩余时值部分）
  const labelOp = g.ops[idxL];
  assert.ok(labelOp.y < jy, '音块标签应位于判定线上方');
  // 音块 L/R 标签用深色字压在角色色上，保证正文对比度 ≥ 4.5:1（此处按 WCAG 相对亮度核算）
  assert.ok(labelOp.color[0] < 0.2 && labelOp.color[1] < 0.25, '音块标签应为深色字');
  const relLum = (c) => {
    const f = (v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
  };
  for (const roleHex of [0x5AB0FF, 0xF0A35A, 0xAAB3BF]) {
    const bg = hexRgb(roleHex);
    const ratio = (Math.max(relLum(bg), relLum(labelOp.color)) + 0.05) / (Math.min(relLum(bg), relLum(labelOp.color)) + 0.05);
    assert.ok(ratio >= 4.5, '标签对角色色对比度不足: ' + roleHex.toString(16) + ' ' + ratio.toFixed(2));
  }
});

test('消息容错：窗口版本/乱序、坏项、重复/不可用路由、未知路由回落、设置被重复设备关闭', () => {
  const h = loadUi([1120, 780]);
  const { context, g, out } = h;
  context.clock = h.clock;
  // 窗口先于快照到达
  feedWin(context, { id: 2, version: 5, occurrences: [['t9', 't9', 72, 5, 6, 'left', 80, 0, 0]] });
  feed(context, baseSnap({ seq: 1 }));
  context.paint();
  assert.deepEqual(Array.from(context.uiLastView.blocks, b => b.id), ['t9']);
  // 旧版本窗口忽略
  feedWin(context, { id: 99, version: 4, occurrences: [['old', 'old', 60, 5, 6, 'left', 80, 0, 0]] });
  context.paint();
  assert.deepEqual(Array.from(context.uiLastView.blocks, b => b.id), ['t9']);
  // 同版本更大 id 接受
  feedWin(context, { id: 3, version: 5, occurrences: [['t10', 't10', 74, 5, 6, 'right', 80, 0, 0]] });
  context.paint();
  assert.deepEqual(Array.from(context.uiLastView.blocks, b => b.id), ['t10']);
  // 同版本更小 id 忽略
  feedWin(context, { id: 1, version: 5, occurrences: [['old2', 'old2', 60, 5, 6, 'left', 80, 0, 0]] });
  context.paint();
  assert.deepEqual(Array.from(context.uiLastView.blocks, b => b.id), ['t10']);
  // 坏 occurrence 跳过、不崩
  feedWin(context, {
    id: 4, version: 6, occurrences: [
      ['bad', 'bad', 200, 5, 6, 'left', 80, 0, 0], ['zero', 'zero', 60, 6, 6], ['y', 'y', 60, 6, 5], null, 'str',
      ['ok', 'ok', 60, 5, 6, 'left', 80, 0, 0],
    ],
  });
  context.paint();
  assert.deepEqual(Array.from(context.uiLastView.blocks, b => b.id), ['ok']);
  // 坏窗口消息忽略，保留当前
  context.ylwin('{bad');
  context.ylwin(JSON.stringify({ id: 9, version: 9 })); // 缺 occurrences 也不误清
  context.paint();
  assert.deepEqual(Array.from(context.uiLastView.blocks, b => b.id), ['ok']);

  // 重复设备：只在中央显示消息、无热区/练习区；打开中的设置被本地关闭
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  context.paint();
  assert.equal(context.settingsOpen, true);
  clearOut(out);
  feed(context, baseSnap({ seq: 2, route: { state: 'duplicate', message: '' } }));
  assert.equal(context.settingsOpen, false);
  clearTexts(h);
  context.paint();
  assert.ok(g.texts.includes('练琴已在其他设备运行'));
  assert.equal(context.hitRegions.length, 0, '重复设备不提供操作热区');
  assert.equal(context.uiLastView, null);
  assert.equal(cmds(out).some(c => c[0] === 'settingsOpen'), false, '重复设备不额外发命令');

  // 不可用：消息 + 重试
  feed(context, baseSnap({ seq: 3, route: { state: 'unavailable', message: '' } }));
  clearTexts(h);
  context.paint();
  assert.ok(g.texts.includes('练琴暂不可用'));
  assert.ok(g.texts.includes('重试'));
  const retry = hit(h, r => r.action === 'retry');
  assert.ok(retry);
  assertHitsValid(h, 1120, 780, 'unavailable');
  clearOut(out);
  clickCenter(h, retry);
  assert.deepEqual(cmds(out), [['retry']]);

  // 恢复 active
  feed(context, baseSnap({ seq: 4 }));
  context.paint();
  assert.ok(context.uiLastView);
  assert.ok(hit(h, r => r.action === 'panic'));

  // passive/未知路由状态不得启用练习区：按不可用给提示与重试
  feed(context, baseSnap({ seq: 5, route: { state: 'mystery', message: '' } }));
  clearTexts(h);
  context.paint();
  assert.equal(context.uiLastView, null);
  assert.ok(context.snap.route.state === 'unavailable');
  assert.ok(g.texts.includes('练琴暂不可用'));
  feed(context, baseSnap({ seq: 6, route: { state: 'passive', message: '' } }));
  context.paint();
  assert.equal(context.snap.route.state, 'unavailable');
  assert.ok(hit(h, r => r.action === 'retry'));
  feed(context, baseSnap({ seq: 7, route: { state: 'active', message: '' } }));
  context.paint();
  assert.ok(context.uiLastView);
});

test('设置列表：16 轨滚动可达全部可选轨（弹奏轨禁选），长名可查看全名，滚动中热区合法；滚回顶部', () => {
  const longName = '这是一个非常长的左手谱面轨道名称'.repeat(4);
  const tracks = [{ key: 'tk0', index: 0, name: '钢琴弹奏轨', role: 'none', isPlayingTrack: 1 }];
  for (let i = 1; i < 16; i++) {
    tracks.push({ key: 'tk' + i, index: i, name: i === 1 ? longName : '轨道' + i, role: i === 2 ? 'left' : 'none', isPlayingTrack: 0 });
  }
  const h = setup([760, 520], {}, {}, tracks);
  const { context, g } = h;
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  context.paint();
  assertHitsValid(h, 760, 520, 'scroll-top');
  const nameRegion = hit(h, r => r.action === 'trackSelect' && r.a === 'tk1');
  assert.ok(nameRegion);
  clickCenter(h, nameRegion);
  context.paint();
  assertHitsValid(h, 760, 520, 'detail');
  assert.ok(g.texts.join('').includes(longName), '选中后应展示完整长轨道名');

  const seen = new Set();
  let pages = 0;
  for (let guard = 0; guard < 40; guard++) {
    pages++;
    assertHitsValid(h, 760, 520, 'scroll-' + guard);
    for (const r of context.hitRegions) if (r.action === 'roleSelect') seen.add(r.a);
    const down = hit(h, r => r.action === 'scroll' && r.a > 0);
    if (!down) break;
    clickCenter(h, down);
    context.paint();
  }
  assert.ok(pages > 1, '16 轨在 760×520 应需要滚动');
  for (let i = 1; i < 16; i++) assert.ok(seen.has('tk' + i), '缺少可访问轨道 tk' + i);
  assert.equal(seen.has('tk0'), false, '弹奏轨不得出现角色热区');

  let ups = 0;
  for (let guard = 0; guard < 40; guard++) {
    const up = hit(h, r => r.action === 'scroll' && r.a < 0);
    if (!up) break;
    clickCenter(h, up);
    context.paint();
    ups++;
  }
  assert.ok(ups > 0, '应能向上滚回');
  assert.ok(hit(h, r => r.action === 'trackSelect' && r.a === 'tk0'), '滚回顶部后首行可见');
});

test('轨道身份：待确认可手动确认、缺失/弹奏轨禁选、隐藏未分手数量与待确认计数；缺失轨不猜测', () => {
  const tracks = [
    { key: '11', index: 0, name: 'Piano', role: 'none', isPlayingTrack: 1 },
    { key: '21', index: 1, name: 'Ambiguous', role: 'left', pending: 1 },
    { key: '22', index: 2, name: 'Gone', role: 'right', missing: 1 },
    { key: '23', index: 3, name: 'New', role: 'none' },
  ];
  const h = setup([1120, 780], { hiddenUnsplit: 3 }, {}, tracks);
  const { context, g, out } = h;
  feedTracks(context, tracks, 2);
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  context.paint();
  assert.ok(g.texts.includes('待确认'));
  assert.ok(g.texts.includes('缺失'));
  assert.ok(g.texts.includes('单手已隐藏未分手 3 个目标'));
  assert.ok(g.texts.includes('待确认 2 条轨道身份'));
  assert.ok(hit(h, r => r.action === 'roleSelect' && r.a === '21' && r.b === 'left'));
  assert.equal(hit(h, r => r.action === 'roleSelect' && r.a === '22'), undefined, '缺失轨禁选');
  assert.equal(hit(h, r => r.action === 'roleSelect' && r.a === '11'), undefined, '弹奏轨禁选');
  clearOut(out);
  clickCenter(h, hit(h, r => r.action === 'roleSelect' && r.a === '21' && r.b === 'right'));
  context.paint();
  clickCenter(h, hit(h, r => r.action === 'applyRoles'));
  const apply = cmds(out).find(c => c[0] === 'applyRoles');
  assert.deepEqual(JSON.parse(apply[1]), [
    { key: '11', role: 'none' }, { key: '21', role: 'right' }, { key: '22', role: 'right' }, { key: '23', role: 'none' },
  ]);
});

test('设置原位覆盖：配置时顶栏手部/示范/急停仍可一次点击；关闭后恢复同一演奏区布局', () => {
  const h = setup([760, 520], {}, {}, baseTracks());
  const { context, out } = h;
  const v0 = context.uiLastView;
  const geo0 = { kb: v0.keyboardHeight, jy: v0.judgementY, ky: v0.keyboardY };
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  context.paint();
  assertHitsValid(h, 760, 520, 'narrow settings');
  clearOut(out);
  clickSet(h, 'handMode', 'leftOnly');
  clickSet(h, 'demoOn', 1);
  clickCenter(h, hit(h, r => r.action === 'panic'));
  const sent = cmds(out);
  assert.ok(sent.some(c => c[0] === 'set' && c[1] === 'handMode' && c[2] === 'leftOnly'));
  assert.ok(sent.some(c => c[0] === 'set' && c[1] === 'demoOn' && c[2] === 1));
  assert.ok(sent.some(c => c[0] === 'panic'));
  clearOut(out);
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  assert.equal(context.settingsOpen, false);
  assert.deepEqual(cmds(out)[cmds(out).length - 1], ['settingsOpen', 0]);
  context.paint();
  const v1 = context.uiLastView;
  assert.ok(v1);
  assert.equal(v1.keyboardHeight, geo0.kb);
  assert.equal(v1.judgementY, geo0.jy);
  assert.equal(v1.keyboardY, geo0.ky);
  assert.equal(hit(h, r => r.action === 'applyRoles'), undefined);
  assert.equal(context.uiLayout.settings, null);
});

test('视觉拍位插值：只用 snap.beat+经过时间×BPM 并循环回绕；停播/过期回落；不产生业务命令', () => {
  const h = loadUi([1120, 780]);
  const { context, out } = h;
  h.clock.now = 1000;
  feed(context, baseSnap({ seq: 1, beat: 3.5, t: 1000, bpm: 120, playing: 1, loop: 1, loopStart: 0, loopEnd: 4 }));
  feedWin(context, baseWin({
    occurrences: [['t1', 't1', 60, 1, 2, 'left', 90, 0, 0]],
    loopActive: true, loopMarkers: [{ beat: 4, nextBeat: 0, round: 0 }],
  }));
  clearOut(out);
  h.clock.now = 1300; // +0.6 拍 → 4.1 → 回绕到 0.1
  context.paint();
  assert.ok(Math.abs(context.uiLastDisplay.beat - 0.1) < 1e-9);
  assert.equal(context.uiLastDisplay.wrapped, true);
  assert.ok(Math.abs(context.uiLastView.currentBeat - 0.1) < 1e-9);
  const blk = context.uiLastView.blocks[0];
  const ppb = context.uiLastView.waterfall.pixelsPerBeat;
  assert.ok(Math.abs((context.uiLastView.judgementY - (blk.y + blk.h)) - 0.9 * ppb) < 1e-6);
  assert.deepEqual(cmds(out).filter(c => c[0] !== 'uiHello'), [['uiAck', 1]], '插值不产生任何 set/panic 命令');

  // 停播：不插值
  feed(context, baseSnap({ seq: 2, beat: 2, t: 1000, playing: 0 }));
  h.clock.now = 5000;
  context.paint();
  assert.equal(context.uiLastDisplay.interpolated, false);
  assert.equal(context.uiLastDisplay.beat, 2);
  // 过期样本（>400ms 未更新）：回落 snap.beat，不快进
  feed(context, baseSnap({ seq: 3, beat: 2, t: 5000, playing: 1 }));
  h.clock.now = 5500;
  context.paint();
  assert.equal(context.uiLastDisplay.stale, true);
  assert.equal(context.uiLastDisplay.interpolated, false);
  assert.equal(context.uiLastView.currentBeat, 2);
  assert.equal(cmds(out).some(c => c[0] === 'set' || c[0] === 'panic'), false);
});

test('文本缓存与热区失效：静态帧不重复测量文字；resize 清缓存/重建热区；paint 不改快照；事件存储有界', () => {
  const h = setup([1120, 780], {}, {}, baseTracks());
  const { context, g } = h;
  const m1 = g.measureCalls;
  const layoutRef = context.uiLayout;
  context.paint();
  context.paint();
  assert.equal(g.measureCalls, m1, '相同尺寸与状态下重复绘制不应重新测量文字');
  assert.equal(context.uiLayout, layoutRef, '布局缓存应复用');
  const snapBefore = JSON.stringify(context.snap);
  context.paint();
  assert.equal(JSON.stringify(context.snap), snapBefore, 'paint 不得修改快照状态');

  // 尺寸变化：热区立即失效、文字缓存清空、重建后在新边界内
  g.size = [1400, 900];
  context.onresize(1400, 900);
  assert.equal(context.hitRegions.length, 0, 'resize 后旧热区立即失效');
  context.paint();
  assert.ok(g.measureCalls > m1, 'resize 清空文字缓存后应重新测量');
  assert.equal(context.uiLayout.W, 1400);
  assertHitsValid(h, 1400, 900, 'resized');
  assert.equal(context.uiLastDisplay.beat, 4, '尺寸变化不影响拍位');
  assert.deepEqual(Array.from(context.uiLastView.blocks, b => b.pitch), [60, 64, 67], '尺寸变化不影响音高');

  // 文字缓存有上限
  for (let i = 0; i < 3000; i++) context.uiTextW('cache-key-' + i, 12);
  assert.ok(context.uiTextCacheCount <= 1500, '文字缓存必须有上限');

  // 事件存储有界：持续重合/余光/提示都按时间与键数截断
  for (let i = 0; i < 100; i++) {
    feed(context, baseSnap({
      seq: 100 + i, t: 1000 + i,
      onsets: [{ seq: i, pitch: 36 + (i % 49), kind: 'hit', targetKey: 't' + i }],
      sustains: [{ key: 's' + i, targetId: 't' + i, pitch: 36 + (i % 49), role: 'left', onsetBeat: 2, endBeat: 3 }],
    }));
    context.paint();
  }
  feed(context, baseSnap({ seq: 300, t: 1200, onsets: [], sustains: [] }));
  context.paint();
  assert.ok(Object.keys(context.uiOnsets).length <= 49);
  assert.ok(context.uiTrails.length <= 49, '余光记录最多保留 49 条');
  assert.ok(Object.keys(context.uiActiveSustains).length === 0);
  // 批量满 49 键的权威 onsets 也受键数限制
  const many = [];
  for (let p = 36; p <= 84; p++) many.push({ seq: p, pitch: p, kind: 'hit', targetKey: 't' + p });
  feed(context, baseSnap({ seq: 301, t: 1800, onsets: many }));
  context.paint();
  assert.equal(Object.keys(context.uiOnsets).length, 49);
  assert.equal(context.uiLastFeedback.symbols.length, 49);
});

test('不同键数的两端标签、越界文案、实按与满键余光随切换同步', () => {
  const h = setup([760, 520], {}, { occurrences: [
    ['lo', 'lo', 20, 5, 6, 'left', 90, 0, 0],
    ['hi', 'hi', 109, 5, 6, 'right', 90, 0, 0],
  ] });
  let seq = 1;
  for (const [keyboardSize, low, high, first, last] of [
    [61, 36, 96, 'C2', 'C7'], [88, 21, 108, 'A0', 'C8'], [49, 36, 84, 'C2', 'C6'],
  ]) {
    const pitches = Array.from({ length: keyboardSize }, (_, i) => low + i);
    const sustains = pitches.map(pitch => ({ key: 'n' + pitch, pitch, role: 'left', onsetBeat: 4, endBeat: 5 }));
    feed(h.context, baseSnap({ seq: ++seq, keyboardSize, sustains, livePitches: [low, high] }));
    clearTexts(h);
    h.context.paint();
    for (const label of [first, last]) assert.ok(h.g.texts.includes(label));
    assert.ok(h.g.texts.some(t => t.includes('低于 ' + first)));
    assert.ok(h.g.texts.some(t => t.includes('高于 ' + last)));
    assert.ok(h.context.uiLastView.liveSet[low] && h.context.uiLastView.liveSet[high]);
    feed(h.context, baseSnap({ seq: ++seq, keyboardSize }));
    h.context.paint();
    assert.equal(h.context.uiLastFeedback.trails.length, keyboardSize);
  }
});

test('max_protocol：不存在未验证宿主能力时也能绘制（无路径 API、渐变抛错回退、无 DOM/定时器全局）', () => {
  // 1) 没有 line_to/close_path 等路径方法：符号用实色矩形步进
  let h = loadUi([1120, 780], { noPath: true });
  h.clock.now = 1000;
  feed(h.context, baseSnap({
    livePitches: [],
    onsets: [
      { seq: 1, pitch: 60, kind: 'hit', targetKey: 't1' },
      { seq: 2, pitch: 64, kind: 'early', accent: 1, targetKey: 't2' },
      { seq: 3, pitch: 67, kind: 'late', accent: 1, targetKey: 't3' },
    ],
  }));
  feedWin(h.context, baseWin());
  clearTexts(h);
  h.clock.now = 1050;
  h.context.paint();
  assert.equal(h.context.uiLastFeedback.symbols.length, 3);
  const kbY = h.context.uiLastView.keyboardY;
  assert.ok(anyColor(h, 0x46FFCA, { yMin: kbY }), '无路径时命中菱形/环仍以矩形绘制');
  assert.ok(anyColor(h, 0x66DEFF, { yMin: kbY }), '无路径时青色折角仍绘制');
  assert.ok(anyColor(h, 0xFFBA67, { yMin: kbY }), '无路径时暖色折角仍绘制');

  // 2) 原生渐变 API 抛错：回退到矩形条带，不崩
  h = loadUi([1120, 780], { nativeGradient: true, gradientThrows: true });
  h.clock.now = 1000;
  feed(h.context, baseSnap());
  feedWin(h.context, baseWin());
  clearTexts(h);
  h.context.paint();
  assert.ok(h.context.uiLastView.blocks.length === 3);
  assert.equal(h.context.uiLastView.blocks[0].labelVisible, true);
  assert.ok(anyColor(h, 0x5AB0FF, { yMin: 48 }));

  // 3) 原生渐变 API 正常（仅模拟调用路径）：绘制继续
  h = loadUi([1120, 780], { nativeGradient: true });
  h.clock.now = 1000;
  feed(h.context, baseSnap());
  feedWin(h.context, baseWin());
  h.context.paint();
  assert.ok(h.context.uiLastView.blocks.length === 3);
  assert.equal(h.context.uiLastFeedback.symbols.length, 0);

  // 4) 测试上下文没有 document/window/Canvas/定时器；走到这里说明 UI 不依赖它们
  const ctx = h.context;
  assert.equal(typeof ctx.document, 'undefined');
  assert.equal(typeof ctx.window, 'undefined');
  assert.equal(typeof ctx.setTimeout, 'undefined');
  assert.equal(typeof ctx.requestAnimationFrame, 'undefined');
  assert.equal(typeof ctx.Canvas, 'undefined');
});

test('与核心当前 payload 形状对齐：ylwin 11 字段数组、ylsnap 扩展字段、yltracks pending 数组、onsets 自带 t', () => {
  const h = loadUi([1120, 780]);
  const { context, g, clock } = h;
  clock.now = 5000;
  // 当前 core buildWindow() 的形状（id/version/anchorBeat/throughBeat/previewBeats/loopActive/loopInfo/loopMarkers/truncated/occurrences）
  feedWin(context, {
    id: 7, version: 2, anchorBeat: 3.75, throughBeat: 13.75, previewBeats: 8,
    loopActive: false, loopInfo: null, loopMarkers: [], truncated: false,
    occurrences: [
      ['t1', 't1', 60, 4.25, 4.5, 'left', 100, 0, 0, 4.25, 4.5],
      ['t1', 't1@r1', 60, 8.25, 8.5, 'left', 100, 1, 1, 4.25, 4.5],
    ],
  });
  // 当前 core buildUiSnapshot() 的形状（含 beatValid/winId/pendingRoles/route/status 等）
  feed(context, {
    seq: 11, t: 4900, beat: 4.5, bpm: 120, playing: 1, loop: 0, loopStart: 0, loopEnd: 0,
    beatValid: 1, scoreVersion: 2, winId: 7, playingTrackName: '—', handMode: 'both',
    demoOn: 0, demoArmed: 0, accompanyOn: 0, feedbackOn: 1, previewBeats: 8, displayMode: 'hands',
    hitMs: 40, earlyLateMs: 150, calibrationMs: 0, livePitches: [],
    sustains: [{ key: 't1', targetId: 't1', occurrenceKey: 't1', pitch: 60, role: 'left', onsetBeat: 4.25, endBeat: 4.5, roundIndex: 0 }],
    onsets: [{ seq: 32, pitch: 60, kind: 'hit', accent: 1, t: 4950, targetId: 't1', occurrenceKey: 't1' }],
    feedbackEpoch: 4, hiddenUnsplit: 2, route: { state: 'active', message: '' },
    status: { code: 'no_input', text: '', action: '' },
    chart: { total: 2, visible: 2 }, pendingRoles: 1,
  });
  // 当前 core buildTracksPayload() 的形状（tracks 无逐轨 pending 标记，pending 独立数组）
  feedTracks(context, [
    { key: '11', index: 0, name: 'Piano', role: 'none', isPlayingTrack: 1, clips: 1, midiClips: 1, isMidi: true },
    { key: '12', index: 1, name: 'LH', role: 'left', isPlayingTrack: 0, clips: 1, midiClips: 1, isMidi: true },
  ], 1);
  context.yltracks(JSON.stringify({
    tracks: [
      { key: '11', index: 0, name: 'Piano', role: 'none', isPlayingTrack: 1, clips: 1, midiClips: 1, isMidi: true },
      { key: '12', index: 1, name: 'LH', role: 'left', isPlayingTrack: 0, clips: 1, midiClips: 1, isMidi: true },
    ],
    pending: [{ role: 'right', status: 'pending', reason: 'ambiguous', fingerprint: 'abc' }],
    pendingCount: 1,
  }));
  clearTexts(h);
  context.paint();
  const view = context.uiLastView;
  assert.equal(view.blocks.length, 2);
  const c1 = view.blocks.find(b => b.visualId === 't1');
  const c2 = view.blocks.find(b => b.visualId === 't1@r1');
  assert.ok(c1 && c2);
  assert.equal(c2.isPreviewCopy, true);
  assert.equal(c1.sustain, true, 'base targetId 匹配当前轮 occurrence');
  assert.equal(c2.sustain, false, '副本不应被当前 sustain 点亮');
  // 视觉插值：4.5 + (5000-4900)*120/60000 = 4.7
  assert.ok(Math.abs(context.uiLastDisplay.beat - 4.7) < 1e-9);
  // onsets 自带 t=4950，age=50ms（不使用快照 t）
  const sym = context.uiLastFeedback.symbols[0];
  assert.equal(sym.kind, 'hit');
  assert.ok(Math.abs(sym.age - 50) < 1e-6, 'onsets.t 用作起音时间');
  // no_input 静默
  assert.equal(context.hitRegions.some(r => r.action === 'statusBtn'), false);
  // 设置里展示 hiddenUnsplit 与 pendingCount（来自 snapshot pendingRoles / yltracks pendingCount）
  clickCenter(h, hit(h, r => r.action === 'settingsToggle'));
  context.paint();
  assert.ok(g.texts.includes('单手已隐藏未分手 2 个目标'));
  assert.ok(g.texts.includes('待确认 1 条轨道身份'));
  // 非弹奏轨可选择角色，弹奏轨仍禁选
  assert.ok(hit(h, r => r.action === 'roleSelect' && r.a === '12' && r.b === 'left'));
  assert.equal(hit(h, r => r.action === 'roleSelect' && r.a === '11'), undefined);
});

test('三连音拍位容差回归：未取整 sustain(1/3)/微差 end 仍点亮同一 occurrence 的白边/扫光；松开后余光同理且不串下一同音', () => {
  const h = loadUi([1120, 780]);
  const { context, g, clock } = h;
  clock.now = 1000;
  feedWin(context, {
    id: 1, version: 2,
    occurrences: [
      ['tri', 'tri', 60, 0.33333, 1.0, 'left', 90, 0, 0, 0.33333, 1.0],
      ['nxt', 'nxt', 60, 1.33333, 1.66667, 'left', 90, 0, 0, 1.33333, 1.66667],
      ['oth', 'oth', 64, 0.33333, 1.0, 'right', 90, 0, 0, 0.33333, 1.0],
    ],
    loopActive: false, loopInfo: null, loopMarkers: [],
  });
  feed(context, baseSnap({
    seq: 1, t: 1000, beat: 0.5, livePitches: [60, 64],
    sustains: [
      // occurrence 0.33333/1.0（round 5 位）；sustain 未取整 1/3 ≈ 0.3333333、end 1.00001（差 ≤1e-4）
      { key: 's-tri', targetId: 'tri', pitch: 60, role: 'left', onsetBeat: 1 / 3, endBeat: 1.00001 },
      // 起音差 2e-4（>1e-4）：不应点亮块，仅保留光束
      { key: 's-oth', targetId: 'oth', pitch: 64, role: 'right', onsetBeat: 0.66666, endBeat: 1.0 },
    ],
  }));
  clearTexts(h);
  context.paint();
  let view = context.uiLastView;
  let tri = view.blocks.find(b => b.id === 'tri');
  let nxt = view.blocks.find(b => b.id === 'nxt');
  let oth = view.blocks.find(b => b.id === 'oth');
  assert.ok(tri && nxt && oth);
  assert.equal(tri.sustain, true, '三连音 sustain 应点亮同一 occurrence');
  assert.equal(nxt.sustain, false, '不能串下一同音');
  assert.equal(oth.sustain, false, '起止拍差超过 1e-4 不匹配');
  assert.equal(view.sustainBeams.length, 2, '两条 sustain 均保留光束');

  // 白边：tri 未来段 1.5px 白描边
  const whiteStroke = g.strokes.some(o => o.color[0] > 0.95 && o.color[1] > 0.95 && o.color[2] > 0.95
    && o.color[3] > 0.9 && Math.abs(o.x - (tri.x + 0.75)) < 0.01 && Math.abs(o.y - (tri.futureY + 0.75)) < 0.01);
  assert.ok(whiteStroke, '三连音持续重合应有白色描边');
  // 扫光：tri 未来段内的白色低透明度渐变条带
  const sweep = g.fills.some(o => o.color[0] > 0.95 && o.color[1] > 0.95 && o.color[2] > 0.95
    && o.color[3] > 0.02 && o.color[3] <= 0.25
    && o.x >= tri.x + 0.9 && o.x + o.w <= tri.x + tri.w - 0.9 + 1e-6
    && o.y >= tri.futureY + 0.9 && o.y + o.h <= tri.futureY + tri.futureH - 0.9 + 1e-6);
  assert.ok(sweep, '三连音持续重合应有剩余时值扫光');
  // oth 不匹配，不应有白边
  const othWhite = g.strokes.some(o => o.color[0] > 0.95 && o.color[1] > 0.95 && o.color[2] > 0.95
    && o.color[3] > 0.9 && o.x >= oth.x - 0.01 && o.x <= oth.x + oth.w);
  assert.equal(othWhite, false, '超过容差不点亮白边');

  // 松开：新快照无 sustains，trail 使用同样 1e-4 容差，只跟随 tri
  clock.now = 1100;
  feed(context, baseSnap({ seq: 2, t: 1100, beat: 0.5, livePitches: [], sustains: [] }));
  context.paint();
  view = context.uiLastView;
  tri = view.blocks.find(b => b.id === 'tri');
  nxt = view.blocks.find(b => b.id === 'nxt');
  oth = view.blocks.find(b => b.id === 'oth');
  assert.equal(context.uiLastFeedback.trails.length, 2);
  assert.equal(tri.trailKey, 's-tri');
  assert.ok(tri.trailAlpha > 0.99, '余光应跟随同一 occurrence');
  assert.equal(nxt.trailAlpha, 0, '余光不串下一同音');
  assert.equal(oth.trailAlpha, 0, '超过容差不匹配余光');
  assert.equal(view.trailBeams.length, 2);
  // tri 上有角色提亮色余光描边（高 alpha），下一条同音没有
  const lightLeft = [0.35294 + (1 - 0.35294) * 0.5, 0.6902 + (1 - 0.6902) * 0.5, 1.0];
  const isTrailStroke = (o, blk) => o.color[3] > 0.6
    && Math.abs(o.color[0] - lightLeft[0]) < 0.02 && Math.abs(o.color[1] - lightLeft[1]) < 0.02 && o.color[2] > 0.95
    && o.y >= blk.y - 0.01 && o.y <= blk.y + blk.h;
  assert.ok(g.strokes.some(o => isTrailStroke(o, tri)), '余光应在该 occurrence 上绘制高亮描边');
  assert.equal(g.strokes.some(o => isTrailStroke(o, nxt)), false, '下一同音不应有余光描边');
});

test('键盘绘制顺序：白键目标框先于任何黑键填充，且分段框矩形不与任何黑键矩形相交；黑键框仍在其后；键名标签在键盘末层', () => {
  const h = setup([1120, 780], { livePitches: [] }, {
    occurrences: [
      ['wL', 'wL', 62, 5, 6, 'left', 90, 0, 0],
      ['wR', 'wR', 62, 5, 6, 'right', 90, 0, 0], // D4 白键，左右各邻接一个黑键，双角色分段
      ['bR', 'bR', 61, 5, 6, 'right', 90, 0, 0], // C#4 黑键，有目标框
    ],
  });
  const { context, g } = h;
  const view = context.uiLastView;
  const kb = view.keyboard;
  const kbY = view.keyboardY;
  const eps = 1e-6;
  const blackRects = kb.blackKeys.map(k => ({ x: k.x, y: k.y, w: k.w, h: k.h }));
  assert.equal(blackRects.length, 20);

  // 白键 D4 的目标框条：角色色、落在键盘区且矩形完全位于 D4 白键内
  const wkD4 = kb.keysByPitch[62];
  const whiteFrameOps = [];
  const containedInBlack = (o) => blackRects.some(b => o.x >= b.x - eps && o.x + o.w <= b.x + b.w + eps
    && o.y >= b.y - eps && o.y + o.h <= b.y + b.h + eps);
  g.ops.forEach((o, idx) => {
    if (o.op !== 'fill') return;
    if (!(nearRGB(o.color, 0x5AB0FF) || nearRGB(o.color, 0xF0A35A))) return;
    if (o.y < kbY - eps) return;
    if (o.x < wkD4.x - eps || o.x + o.w > wkD4.x + wkD4.w + eps) return;
    if (o.y < wkD4.y - eps || o.y + o.h > wkD4.y + wkD4.h + eps) return;
    if (containedInBlack(o)) return; // 完全落在某个黑键矩形内的是黑键目标框条，不是白键框
    whiteFrameOps.push({ idx, o });
  });
  assert.ok(whiteFrameOps.length >= 4, 'D4 白键目标框应有顶/底/左右分段条，实际 ' + whiteFrameOps.length);
  // 黑键底色填充（20 个）
  const blackFillIdx = [];
  g.ops.forEach((o, idx) => {
    if (o.op !== 'fill') return;
    if (!nearRGB(o.color, 0x252A30, 0.004)) return;
    if (Math.abs(o.h - kb.blackKeys[0].h) > 0.01) return;
    blackFillIdx.push(idx);
  });
  assert.ok(blackFillIdx.length >= 20, '应有 20 个黑键底色填充');
  const firstBlackFill = Math.min(...blackFillIdx);
  const lastWhiteFrame = Math.max(...whiteFrameOps.map(x => x.idx));
  assert.ok(lastWhiteFrame < firstBlackFill, '白键目标框必须在任何黑键填充之前绘制（不再压住黑键）');
  // 白键目标框仍在白键底色/描边之后
  const lastWhiteStroke = Math.max(...g.ops.map((o, idx) => (o.op === 'stroke' && nearRGB(o.color, 0x3A434E, 0.004)) ? idx : -1));
  assert.ok(Math.min(...whiteFrameOps.map(x => x.idx)) > lastWhiteStroke, '白键目标框应在白键描边之后');

  // 坐标断言：每个白键框矩形都不与任何黑键矩形相交（允许边界相切，零重叠面积）
  for (const f of whiteFrameOps) {
    const r = f.o;
    for (const b of blackRects) {
      const ow = Math.min(r.x + r.w, b.x + b.w) - Math.max(r.x, b.x);
      const oh = Math.min(r.y + r.h, b.y + b.h) - Math.max(r.y, b.y);
      assert.equal(ow > 0.01 && oh > 0.01, false,
        '白键目标框矩形与黑键矩形相交 ' + JSON.stringify({ frame: { x: r.x, y: r.y, w: r.w, h: r.h }, black: b }));
    }
  }

  // 黑键 C#4 目标框仍应在黑键填充与描边之后
  const bkCs4 = kb.keysByPitch[61];
  const blackFrameOps = [];
  g.ops.forEach((o, idx) => {
    if (o.op !== 'fill') return;
    if (!nearRGB(o.color, 0xF0A35A)) return;
    if (o.x < bkCs4.x - eps || o.x + o.w > bkCs4.x + bkCs4.w + eps) return;
    if (o.y < bkCs4.y - eps || o.y + o.h > bkCs4.y + bkCs4.h + eps) return;
    blackFrameOps.push({ idx, o });
  });
  assert.ok(blackFrameOps.length >= 4, '黑键目标框存在');
  const lastBlackStroke = Math.max(...g.ops.map((o, idx) => (o.op === 'stroke'
    && nearRGB(o.color, 0x4A5560, 0.004) && Math.abs(o.h - (bkCs4.h - 1)) < 0.01) ? idx : -1));
  assert.ok(Math.min(...blackFrameOps.map(x => x.idx)) > lastBlackStroke, '黑键目标框应在黑键描边之后');
  assert.ok(Math.min(...blackFrameOps.map(x => x.idx)) > firstBlackFill, '黑键目标框应在黑键填充之后（只有白键框提前）');

  // 键名标签仍在键盘末层（所有目标框之后），保持可读
  const lastFrame = Math.max(lastWhiteFrame, ...blackFrameOps.map(x => x.idx));
  for (const name of ['C2', 'C3', 'C4', 'C5', 'C6']) {
    const ti = g.ops.findIndex(o => o.op === 'text' && o.s === name);
    assert.ok(ti > lastFrame, name + ' 键名标签应在所有键盘目标框之后绘制');
  }
});

test('窗口重开/长间隔兜底：重新 uiHello 或相邻快照间隔过大先清旧反馈，不生成假余光；新快照当前 sustain 仍显示；连续帧 520ms 余光保留', () => {
  const occ = [
    ['tA', 'tA', 60, 2, 6, 'left', 80, 0, 0],
    ['tC', 'tC', 64, 4, 9, 'right', 80, 0, 0],
  ];
  const sA = { key: 'sA', targetId: 'tA', pitch: 60, role: 'left', onsetBeat: 2, endBeat: 6 };
  const sC = { key: 'sC', targetId: 'tC', pitch: 64, role: 'right', onsetBeat: 4, endBeat: 9 };
  function freshActive() {
    const h = loadUi([1120, 780]);
    h.clock.now = 1000;
    feedWin(h.context, { id: 1, version: 1, occurrences: occ, loopActive: false, loopInfo: null, loopMarkers: [] });
    feed(h.context, baseSnap({ seq: 1, t: 1000, beat: 5, livePitches: [60, 64], sustains: [sA, sC] }));
    clearTexts(h);
    h.context.paint();
    assert.equal(h.context.uiLastView.sustainBeams.length, 2);
    assert.equal(h.context.uiLastView.blocks.find(b => b.id === 'tA').sustain, true);
    return h;
  }

  // A) 停绘 >250ms 后下次 paint 重新发 uiHello：此前清空旧 active/trails/onsets
  {
    const h = freshActive();
    const { context, out, clock } = h;
    clock.now = 1500;
    clearOut(out);
    context.paint();
    assert.ok(cmds(out).some(c => c[0] === 'uiHello'), '重开/停绘超租约应重发 uiHello');
    assert.equal(Object.keys(context.uiActiveSustains).length, 0, 'uiHello 重报清空旧 active sustain');
    assert.equal(context.uiTrails.length, 0);
    assert.equal(Object.keys(context.uiOnsets).length, 0);
    // 新快照只有 C 仍在持续（A 不在列表）：不得把旧 A 当刚松手生成余光；C 当前 sustain 正常显示
    clock.now = 1530;
    feed(context, baseSnap({ seq: 2, t: 1530, beat: 5, livePitches: [64], sustains: [sC] }));
    context.paint();
    const view = context.uiLastView;
    assert.equal(context.uiTrails.length, 0, 'hello 后旧 A 不生成假余光');
    assert.equal(context.uiLastFeedback.trails.length, 0);
    assert.equal(view.trailBeams.length, 0);
    assert.equal(view.blocks.find(b => b.id === 'tA').trailAlpha, 0);
    assert.equal(view.blocks.find(b => b.id === 'tA').sustain, false);
    assert.equal(view.blocks.find(b => b.id === 'tC').sustain, true, '新快照当前 sustain 仍应显示');
    assert.equal(view.sustainBeams.length, 1);
  }

  // B) 相邻快照到达墙钟间隔 >400ms（快照 t 连续）：处理前清旧反馈，不生成假余光
  {
    const h = freshActive();
    const { context, clock } = h;
    clock.now = 1500; // 距上一份快照到达 500ms
    feed(context, baseSnap({ seq: 2, t: 1010, beat: 5, livePitches: [64], sustains: [sC] })); // 采样 t 仅 +10ms
    assert.equal(context.uiTrails.length, 0, '到达墙钟断层不得把旧 sustain 转为余光');
    assert.equal(Object.keys(context.uiActiveSustains).length, 1, '只保留新快照当前 sustain');
    context.paint(); // 同时触发 hello 重置，但快照视图仍按权威 sustains 绘制
    const view = context.uiLastView;
    assert.equal(view.blocks.find(b => b.id === 'tA').trailAlpha, 0);
    assert.equal(view.blocks.find(b => b.id === 'tC').sustain, true);
    assert.equal(view.trailBeams.length, 0);
  }

  // C) 仅快照采样时间 t 断层（到达墙钟连续，t 跳 700ms）：处理前清旧反馈，不生成假余光
  {
    const h = freshActive();
    const { context, g, clock } = h;
    clearTexts(h);
    const helloBefore = cmds(h.out).filter(c => c[0] === 'uiHello').length;
    feed(context, baseSnap({ seq: 2, t: 1700, beat: 5, livePitches: [64], sustains: [sC] })); // wall gap 0, t gap 700
    assert.equal(context.uiTrails.length, 0, '快照采样时间断层不得把旧 sustain 转为余光');
    assert.equal(Object.keys(context.uiActiveSustains).length, 1);
    context.paint(); // gap 0 → 不发 hello，验证仅靠 t 断层已清旧时间线
    assert.equal(cmds(h.out).filter(c => c[0] === 'uiHello').length, helloBefore, '本次不应重发 hello');
    const view = context.uiLastView;
    assert.equal(view.blocks.find(b => b.id === 'tA').trailAlpha, 0);
    assert.equal(view.blocks.find(b => b.id === 'tC').sustain, true);
    assert.equal(view.trailBeams.length, 0);
    assert.equal(view.blocks.find(b => b.id === 'tA').sustain, false);
    // 旧 A 的余光描边不应出现（无高亮色）
    assert.equal(context.uiLastFeedback.trails.length, 0);
    assert.ok(g);
  }

  // D) 正常连续帧（间隔 ≤200ms）下的 520ms 余光仍保留并逐步淡出
  {
    const h = freshActive();
    const { context, clock } = h;
    // 连续帧保持 A+C 到 1600
    let seq = 1;
    for (const step of [1200, 1400, 1600]) {
      seq++;
      clock.now = step;
      feed(context, baseSnap({ seq, t: step, beat: 5, livePitches: [60, 64], sustains: [sA, sC] }));
      context.paint();
    }
    // 1600 松手（下一帧 sustain 消失）
    seq++;
    clock.now = 1600;
    feed(context, baseSnap({ seq, t: 1600, beat: 5, livePitches: [], sustains: [] }));
    context.paint();
    assert.equal(context.uiLastFeedback.trails.length, 2, '连续帧松手应生成余光');
    let view = context.uiLastView;
    assert.equal(view.trailBeams.length, 2);
    assert.ok(view.blocks.find(b => b.id === 'tA').trailAlpha > 0.99);
    // 连续帧 1700/1800/2000/2100/2260：t=结束时刻 1600 → age 100/200/400/500/660
    for (const step of [1700, 1800, 2000, 2100, 2260]) {
      seq++;
      clock.now = step;
      feed(context, baseSnap({ seq, t: step, beat: 5, livePitches: [], sustains: [] }));
      context.paint();
      view = context.uiLastView;
      if (step === 1800) {
        assert.equal(context.uiLastFeedback.trails.length, 2);
        assert.ok(Math.abs(context.uiLastFeedback.trails[0].alpha - (1 - 200 / 520)) < 1e-6);
        assert.ok(Math.abs(view.blocks.find(b => b.id === 'tA').trailAlpha - (1 - 200 / 520)) < 1e-6);
      }
      if (step === 2100) {
        assert.equal(context.uiLastFeedback.trails.length, 2);
        assert.ok(Math.abs(view.blocks.find(b => b.id === 'tA').trailAlpha - (1 - 500 / 520)) < 1e-6);
      }
    }
    assert.equal(context.uiLastFeedback.trails.length, 0, '超过 520ms 余光结束');
    assert.equal(view.trailBeams.length, 0);
    assert.equal(view.blocks.find(b => b.id === 'tA').trailAlpha, 0);
  }
});

test('密集窗口复用连奏边界，批量路径与逐块绘制的矩形、颜色、标签一致', () => {
  const occurrences = Array.from({ length: 240 }, (_, i) => {
    const start = 3 + i / 30;
    return [i, i, 48 + i % 24, start, start + (i % 3 ? 0.8 : 0.07), i % 2 ? 'left' : 'right', 90, i % 7 === 0, 0];
  });
  function render(batch, level) {
    const { context: ui, g } = loadUi();
    let calls = 0, rects = [];
    const fill = g.fill.bind(g);
    const rect = g.rectangle.bind(g);
    if (batch) {
      g.new_path = () => { rects = []; };
      g.rectangle = (...args) => { rects.push(args); rect(...args); };
      g.stroke = () => { rects = []; };
    }
    g.fill = () => {
      calls++;
      if (!rects.length) fill();
      for (const r of rects) { rect(...r); fill(); }
      rects = [];
    };
    feedWin(ui, baseWin({ occurrences }));
    const cache = ui.winData.prepared;
    feed(ui, baseSnap({ livePitches: [48, 61, 72] }));
    ui.uiDegradeLevel = level;
    ui.paint();
    feed(ui, baseSnap({ seq: 2, beat: 4.05 }));
    ui.paint();
    assert.equal(ui.winData.prepared, cache);
    assert.ok(cache.gaps.some(gap => gap > 0));
    feedWin(ui, baseWin({ id: 2 }));
    assert.notEqual(ui.winData.prepared, cache);
    const ops = g.fills.map(op => JSON.stringify(op, (_, v) => typeof v === 'number' ? +v.toFixed(6) : v)).sort();
    return { calls, ops, texts: g.texts };
  }
  for (const level of [0, 1, 2]) {
    const individual = render(false, level);
    const batch = render(true, level);
    assert.ok(batch.calls < individual.calls);
    assert.deepEqual(batch.texts, individual.texts);
    assert.deepEqual(batch.ops, individual.ops);
  }
});

test('诊断汇总保留播放卡顿计数，停播间隔与窗口重开不产生假慢帧', () => {
  const { context: ui } = loadUi();
  feed(ui, baseSnap());
  ui.uiRecordPaint(1000, 2);
  ui.uiRecordPaint(1068, 7);
  feed(ui, baseSnap({ playing: 0 }));
  ui.uiRecordPaint(1400, 1);
  ui.yldiag(JSON.stringify({ midiPath: 'direct', liveOn: 3, liveOff: 3, maxScoreMs: 14, schedulerGaps: 0, feedbackErrors: 0 }));
  const lines = ui.uiDiagLines().join('\n');
  assert.match(lines, /直通.*按下 3 .*松开 3/);
  assert.match(lines, /1 \/ 1 .*最长 68 ms/);
  assert.match(lines, /绘制峰值 7 ms .*读谱峰值 14 ms/);
  ui.uiPerfResetOnReconnect();
  assert.equal(ui.uiPerf.slowIntervals, 0);
  assert.equal(ui.uiPerf.maxIntervalMs, 0);
});
