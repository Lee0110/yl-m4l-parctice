'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeEnv } = require('./helpers/max-env');
const fs = require('node:fs');
const path = require('node:path');
const { patcher } = JSON.parse(fs.readFileSync(path.join(__dirname, '../build/YL-Practice.maxpat'), 'utf8'));

function setup() {
  const env = makeEnv({ tracks: [
    { id: 101, own: true },
    { id: 201, clips: [{ id: 501, end: 32, notes: [
      { pitch: 60, start_time: 0.25, duration: 2 },
      { pitch: 64, start_time: 0.9, duration: 0.2 },
    ] }] },
  ] });
  const ctx = env.context;
  ctx.init();
  ctx.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  env.run(300, 20);
  return env;
}

// 按产物中的连线回放 MIDI 子图。这里只模拟这些 Max 原语的同步消息顺序。
function connect(env) {
  const ctx = env.context;
  const boxes = new Map(patcher.boxes.map(({ box }) => [box.id, box.text]));
  const source = [...boxes].find(([, text]) => text === 'midiin')[0];
  const core = [...boxes].find(([, text]) => text && text.startsWith('v8 '))[0];
  const lines = patcher.lines.map(({ patchline }) => patchline);
  let mode = 1, gate = 1;
  const output = [];
  function send(id, port, value) {
    const next = lines.filter(l => l.source[0] === id && l.source[1] === port);
    for (const { destination: [to, inlet] } of next) {
      const op = boxes.get(to);
      if (op === 't i i') { send(to, 1, value); send(to, 0, value); }
      else if (op === 't b') send(to, 0, 'bang');
      else if (op === 'i 1') {
        if (inlet === 1) mode = value;
        else send(to, 0, mode);
      } else if (op.startsWith('split ')) {
        const [, lo, hi] = op.split(' ');
        send(to, value >= +lo && value <= +hi ? 0 : 1, value);
      } else if (op === 'gate 2 1') {
        if (inlet === 0) gate = value;
        else send(to, gate - 1, value);
      } else if (op === 'prepend ylObserved') send(to, 0, ['ylObserved', value]);
      else if (op.startsWith('route ')) send(to, op.split(' ').indexOf(value[0]) - 1, value[1]);
      else if (to === core) {
        if (Array.isArray(value)) ctx[value[0]](value[1]);
        else ctx.msg_int(value);
      } else if (op === 'midiout') output.push(value);
      else assert.fail(op);
    }
  }
  const original = ctx.outlet;
  ctx.outlet = (n, ...args) => {
    if (n === 0) send(core, 0, args[0]);
    else if (n === 4 && args[0] === 'ylMidiPath') send(core, 4, args);
    else original(n, ...args);
  };
  return { output, play: bytes => bytes.forEach(b => send(source, 0, b)) };
}

test('原生直通先出声，观察副本不重发，状态字节、踏板、触后与实时消息原样通过', () => {
  const e = setup(), c = e.context;
  const { output, play } = connect(e);
  const bytes = [144, 60, 101, 62, 248, 99, 176, 64, 127, 208, 70, 224, 0, 64,
    128, 60, 54, 62, 0, 176, 64, 0, 240, 1, 2, 247];
  const order = [];
  const observe = c.ylObserved;
  c.ylObserved = b => { order.push(output.length); observe(b); };
  play(bytes);
  assert.deepEqual(output, bytes);
  assert.deepEqual(order, bytes.map((_, i) => i + 1));
  assert.equal(c.engine.stats.liveNoteOn, 2);
  assert.equal(c.engine.stats.liveNoteOff, 2);
  assert.equal(c.engine.getLivePitches().length, 0);
});

test('示范同音仲裁、关示范时的延迟释放和 running status 切回直通', () => {
  const e = setup(), c = e.context;
  const { play, output } = connect(e);
  play([144, 60, 105]);
  c.cmd('set', 'demoOn', 1);
  assert.equal(c.midiPath, 2);
  e.play(0);
  e.run(150, 5);
  assert.deepEqual(output, [144, 60, 105, 144, 60, 90]);
  play([128, 60, 12]);
  assert.equal(output.length, 6);
  c.cmd('set', 'demoOn', 0);
  assert.equal(c.midiPath, 2);
  e.run(10, 5);
  assert.equal(c.midiPath, 1);
  assert.deepEqual(output.slice(6), [128, 60, 0]);
  play([62, 64, 144, 67, 92, 67, 0]);
  assert.deepEqual(output.slice(9), [128, 62, 64, 144, 67, 92, 67, 0]);
  c.cmd('set', 'handMode', 'rightOnly');
  c.cmd('set', 'accompanyOn', 1);
  assert.equal(c.midiPath, 2);
  c.cmd('panic');
  assert.equal(c.midiPath, 1);
});

test('模拟判定报错时，直通和仲裁两条路径均先发出全部和弦，后续松键无遗漏', () => {
  for (const auto of [0, 1]) {
    const e = setup(), c = e.context;
    const { output, play } = connect(e);
    c.cmd('set', 'demoOn', auto);
    e.play(4);
    e.run(25, 5);
    const lengths = [];
    c.engine.judge.evaluate = () => { lengths.push(output.length); throw Error('feedback fault'); };
    const chord = [144, 64, 84, 144, 67, 91, 144, 72, 104, 128, 64, 10, 128, 67, 0, 128, 72, 0];
    play(chord);
    assert.deepEqual(output, chord);
    assert.deepEqual(lengths, [3, 6, 9]);
    assert.equal(c.engine.stats.feedbackErrors, 3);
    assert.equal(c.engine.getLivePitches().length, 0);
  }
});

test('原文缓存命中仍向宿主核对，错误不入缓存，改谱、撤销和非字符串响应仍可见', () => {
  const e = setup(), c = e.context;
  e.play(0);
  e.run(700, 5);
  assert.ok(e.noteReads() >= 3);
  assert.ok(c.scoreSync.counters.notesParseSkips >= 2);
  const original = e.FakeLiveAPI.prototype.call;
  e.FakeLiveAPI.prototype.call = () => '{';
  e.run(650, 5);
  assert.ok(c.scoreFailureSince);
  assert.equal(c.engine.index.targets[0].pitch, 60);
  e.FakeLiveAPI.prototype.call = function (...args) { return JSON.parse(original.apply(this, args)); };
  e.clip(201).notes[0].pitch = 65;
  e.run(400, 5);
  assert.equal(c.engine.index.targets[0].pitch, 65);
  e.FakeLiveAPI.prototype.call = original;
  e.clip(201).notes[0].pitch = 60;
  e.run(400, 5);
  assert.equal(c.engine.index.targets[0].pitch, 60);
  e.clip(201).notes[0].mute = 1;
  e.run(400, 5);
  assert.equal(c.engine.index.targets[0].pitch, 64);
});

test('示范切音不重发整窗，小数循环进入、离开时刷新时间轴', () => {
  const e = setup(), c = e.context;
  c.cmd('set', 'demoOn', 1);
  e.set({ loop: 1, loop_start: 0.625, loop_length: 0.25 });
  e.play(0);
  e.uiHello();
  const run = ms => e.run(ms, 5, { after: () => c.uiAck(c.uiSeq) });
  run(280);
  assert.equal(e.messages('ylwin').length, 1);
  run(75);
  assert.equal(e.win().loopActive, true);
  assert.equal(e.win().anchorBeat, 0.625);
  assert.ok(e.win().occurrences.some(o => o[2] === 60));
  run(120);
  assert.equal(e.win().loopActive, false);
  assert.equal(e.win().anchorBeat, 0.875);
});
