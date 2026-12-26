'use strict';

// 核心与新版浮窗的真实消息契约联动（两个隔离 VM，假 mgraphics；不是 Live 实机渲染）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeEnv } = require('./helpers/max-env.js');

const VM_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'view-model.js'), 'utf8');
const UI_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'ui', 'practice-ui.js'), 'utf8');

function makeGraphics() {
  const g = {
    size: [1120, 780], autofill: 0, relative_coords: 0, texts: [], _fs: 12, _px: 0, _py: 0,
    _rect: [0, 0, 0, 0], _src: [0, 0, 0, 1], _lw: 1, _path: null,
    init() {}, select_font_face() {}, set_font_size(n) { this._fs = n; },
    text_measure(s) { return [String(s).length * this._fs * 0.62, this._fs]; },
    set_source_rgba(r, gg, b, a) { this._src = [r, gg, b, a]; },
    set_line_width(lw) { this._lw = lw; },
    rectangle(x, y, w, h) { this._rect = [x, y, w, h]; this._path = null; },
    fill() { this._path = null; }, stroke() { this._path = null; },
    move_to(x, y) { this._px = x; this._py = y; this._path = [[x, y]]; },
    line_to(x, y) { this._px = x; this._py = y; if (!this._path) this._path = []; this._path.push([x, y]); },
    show_text(s) { this.texts.push(String(s)); },
    redraw() {},
  };
  return g;
}

function connect(env) {
  const g = makeGraphics();
  const out = [];
  const ui = {
    mgraphics: g,
    outlet: (...args) => out.push(args),
    Date: { now: () => env.clock.now },
    Math, JSON, Number, String, Array, Object, Set, Map, Boolean, RegExp, isFinite, parseFloat, parseInt,
  };
  vm.createContext(ui);
  vm.runInContext(VM_SRC + '\n' + UI_SRC, ui, { filename: 'practice-ui.sources.js' });
  let msgPos = 0;
  let outPos = 0;
  function deliver() {
    const msgs = env.out[1];
    while (msgPos < msgs.length) {
      const m = msgs[msgPos++];
      if (m[0] && typeof ui[m[0]] === 'function') ui[m[0]](m[1]);
    }
  }
  function flushUiCommands() {
    while (outPos < out.length) {
      const args = out[outPos++];
      if (args[0] === 0 && args[1] === 'cmd') env.context.cmd(...args.slice(2));
    }
  }
  function paint() {
    deliver();
    ui.paint();
    flushUiCommands();
  }
  function click(pred) {
    const r = ui.hitRegions.find(pred);
    assert.ok(r, 'UI hit region not found');
    ui.onclick(r.x + r.w / 2, r.y + r.h / 2, 0);
    flushUiCommands();
  }
  function tick(ms) {
    const dt = ms || 5;
    env.clock.now += dt;
    if (env.values.is_playing) env.values.current_song_time += dt * env.values.tempo / 60000;
    env.context.bang();
    paint();
  }
  return { ui, g, out, deliver, flushUiCommands, paint, click, tick };
}

test('浮窗静置 2 秒：只有 redraw 才绘制，实按、起播和设置应分别唤醒并恢复确认', () => {
  for (const trigger of ['midi', 'play', 'set']) {
    const env = makeEnv({ tracks: [{ id: 101, name: 'Piano', own: true }] });
    env.context.init();
    env.tick(20);
    const h = connect(env);
    let repaint = false;
    h.g.redraw = () => { repaint = true; };
    function drawIfRequested() {
      h.deliver();
      if (!repaint) return false;
      repaint = false;
      h.paint();
      return true;
    }
    h.paint();
    assert.ok(drawIfRequested());
    env.run(2000, 20);
    assert.equal(drawIfRequested(), false);
    const frames = env.messages('ylsnap').length;
    if (trigger === 'midi') env.sendMidi([144, 62, 80]);
    if (trigger === 'play') env.play(0);
    if (trigger === 'set') env.context.cmd('set', 'feedbackOn', 0);
    env.tick(20);
    assert.equal(env.messages('ylwake').length, 1, trigger);
    assert.equal(env.messages('ylsnap').length, frames);
    assert.ok(drawIfRequested(), '仅请求一次绘制 ' + trigger);
    assert.ok(drawIfRequested(), '重连后收到新快照 ' + trigger);
    assert.equal(env.messages('ylsnap').length, frames + 1);
    assert.equal(env.context.uiPendingSeq, 0);
    if (trigger === 'midi') assert.deepEqual(Array.from(h.ui.snap.livePitches), [62]);
    if (trigger === 'play') assert.equal(h.ui.snap.playing, true);
    if (trigger === 'set') assert.equal(h.ui.snap.feedbackOn, false);
  }
});

test('新 Set 静置后从空态选第 2 轨，完成后能显示谱面并切换示范', () => {
  const env = makeEnv({ tracks: [
    { id: 101, name: 'Kontakt 7', own: true },
    { id: 202, name: 'MIDI', clips: [{ id: 303, start_time: 0, end_time: 8,
      notes: [{ note_id: 1, pitch: 60, start_time: 1, duration: 1, velocity: 80 }] }] },
  ], values: { is_playing: 0, current_song_time: 0 } });
  env.context.init();
  const h = connect(env);
  let dirty = false;
  h.g.redraw = () => { dirty = true; };
  function settle() {
    for (let i = 0; i < 20; i++) {
      env.tick(20);
      h.deliver();
      if (dirty) { dirty = false; h.paint(); }
    }
    env.run(2000, 20);
  }
  h.paint();
  settle();
  h.click(r => r.action === 'statusBtn' && r.a === 'settings');
  settle();
  h.click(r => r.action === 'roleSelect' && r.a === '202' && r.b === 'right');
  settle();
  h.click(r => r.action === 'applyRoles');
  settle();
  assert.equal(h.ui.snap.chart.total, 1);
  assert.equal(h.ui.winData.occurrences.length, 1);
  for (const size of [61, 88, 49]) {
    h.click(r => r.action === 'settingsToggle');
    settle();
    h.click(r => r.a === 'keyboardSize' && r.b === size);
    settle();
    assert.equal(h.ui.snap.keyboardSize, size);
    assert.ok(h.g.texts.includes(size + ' 键'));
    h.click(r => r.action === 'applyRoles');
    settle();
    assert.equal(h.ui.uiLastView.keyboard.keyboardSize, size);
    assert.equal(h.ui.snap.chart.total, 1);
  }
  h.click(r => r.a === 'demoOn');
  settle();
  assert.equal(h.ui.snap.demoOn, true);
  h.click(r => r.action === 'panic');
  settle();
  assert.equal(h.ui.snap.demoOn, false);
});

test('核心↔浮窗联动：真实 ylsnap/ylwin/yltracks 绘制不抛错，UI 点击驱动核心并可恢复快照', () => {
  const env = makeEnv({
    tracks: [
      { id: 101, name: 'Piano', own: true },
      { id: 220, name: '左手旋律', clips: [{ id: 501, start_time: 0, end_time: 8, notes: [
        { note_id: 1, pitch: 60, start_time: 0, duration: 1, velocity: 90 },
        { note_id: 2, pitch: 64, start_time: 1, duration: 2, velocity: 90 },
        { note_id: 3, pitch: 67, start_time: 2, duration: 1, velocity: 90 },
      ] }] },
    ],
    values: { is_playing: 0, current_song_time: 0 },
  });
  env.context.init();
  env.context.cmd('applyRoles', JSON.stringify([{ key: '220', role: 'left' }]));
  for (let i = 0; i < 10; i++) env.run(120, 20);
  assert.equal(env.context.engine.index.counts.targets, 3);
  const h = connect(env);
  h.paint(); // 首帧：UI 发 uiHello，核心回 ylwin + ylsnap
  h.deliver();
  h.ui.paint();
  h.flushUiCommands();
  h.tick(20);
  assert.ok(h.ui.snap, 'UI 收到核心快照');
  assert.ok(h.ui.winData, 'UI 收到可见窗口');
  assert.equal(h.ui.snap.chart.total, 3);
  assert.ok(h.g.texts.some(t => t === 'L'), '音块绘制手部字母');
  assert.ok(h.g.texts.some(t => /Piano/.test(t)), '顶栏显示弹奏轨短名');

  // 点击示范：UI -> cmd set demoOn 1 -> 核心设置 -> 下帧快照回传选中态
  h.click(r => r.action === 'set' && r.a === 'demoOn');
  assert.equal(env.context.engine.settings.demoOn, true);
  h.tick(20);
  assert.equal(h.ui.snap.demoOn, true);
  // 点击“只练左手”：三选一按钮直接发 handMode leftOnly。
  h.click(r => r.action === 'set' && r.a === 'handMode' && (r.b === 'leftOnly' || r.b === 'left'));
  assert.equal(env.context.engine.settings.handMode, 'leftOnly');
  h.tick(20);
  assert.equal(h.ui.snap.handMode, 'leftOnly');

  // 播放 + 示范 + 现场按下；真实快照中的拍位、目标、手部与演出动画由 UI 消费。
  env.play(0);
  h.tick(5);
  for (let i = 0; i < 260; i++) h.tick(5); // 1.3s，到 2.6 拍，三个目标均已加入/经过
  assert.ok(env.bytes().filter((b, i) => i % 3 === 0 && b === 0x90).length >= 2, '设备有示范输出');
  assert.equal(h.ui.winData.version, h.ui.snap.scoreVersion);
  env.sendMidi([0x90, 67, 100, 0x80, 67, 0]);
  h.tick(20);
  assert.equal(h.ui.snap.playing, true);
  assert.equal(h.ui.snap.onsets.length >= 1, true);
  assert.deepEqual(Array.from(h.ui.snap.livePitches), []);
  assert.ok(h.g.texts.length > 0);

  // 打开设置：真实动作名为 settingsToggle；核心按 settingsOpen 订阅推送 yltracks。
  assert.ok(h.ui.hitRegions.find(r => r.action === 'settingsToggle'), '顶栏设置按钮必须可点');
  h.click(r => r.action === 'settingsToggle');
  h.tick(20);
  assert.equal(h.ui.settingsOpen, true);
  assert.ok(h.ui.tracksData && h.ui.tracksData.tracks.length >= 2, '设置页应收到核心轨道列表');
  const leftTrack = h.ui.tracksData.tracks.find(t => t.name === '左手旋律');
  assert.ok(leftTrack, '应列出左手旋律轨');
  assert.equal(leftTrack.role, 'left');
  assert.ok(h.ui.tracksData.tracks.some(t => t.isPlayingTrack && t.name === 'Piano'), '弹奏轨也在列表中且供 UI 禁选');
  // 取消关闭不改变已提交配置。
  const cancel = h.ui.hitRegions.find(r => r.action === 'cancelSettings');
  assert.ok(cancel, '设置页应有取消按钮');
  h.click(r => r.action === 'cancelSettings');
  h.tick(20);
  assert.equal(h.ui.settingsOpen, false);
  assert.equal(env.context.roleView.applied['220'], 'left');
  h.deliver(); // 确保无剩余核心状态消息
});
