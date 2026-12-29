'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { makeEnv } = require('./max-env');

// 只模拟有名称的文本存储和消息转发，不模拟 Live 主线程、Max 符号表或画布光栅化。
function makeLoopEnv(options = {}) {
  const dir = options.dir || path.resolve(__dirname, '../../build');
  const notes = Array.from({ length: options.notes || 160 }, (_, i) => ({
    pitch: 48 + i % 24, start_time: i / 8, duration: 0.25,
  }));
  const e = makeEnv({ bundlePath: path.join(dir, 'core.bundle.js'), bundleSource: options.coreSource,
    tracks: [{ id: 101, own: true }, { id: 201, clips: [{ id: 501, end: 4096, notes }] }] });
  const c = e.context;
  const observers = new Set();
  if (options.watch !== false) {
    Object.defineProperty(e.FakeLiveAPI.prototype, 'property', {
      get() { return this._property || ''; },
      set(value) {
        if (options.watch === 'error') throw new Error('unsupported');
        this._property = value;
        if (value === 'notes') observers.add(this);
        else observers.delete(this);
      },
    });
  }
  const store = new Map();
  class MaxString {
    constructor(value, attr, name) {
      this.name = name;
      if (name && value !== undefined) this.parse(value);
    }
    parse(value) { store.set(this.name, String(value)); }
    stringify() { return store.get(this.name) || ''; }
  }
  if (options.buffers !== false) c.MaxString = MaxString;
  const count = { fills: 0, labels: 0, blocks: 0, paints: 0 };
  const g = {
    size: [1120, 780], init() {}, redraw() {}, new_path() {}, rectangle() {}, ellipse() {},
    move_to() {}, line_to() {}, set_dash() {}, set_source_rgba() {}, set_line_width() {}, select_font_face() {},
    set_font_size(n) { this.fs = n; },
    text_measure(s) { return [String(s).length * this.fs * 0.62, this.fs]; },
    show_text() { count.labels++; }, fill() { count.fills++; }, stroke() { count.fills++; },
  };
  const ui = { mgraphics: g, Date: { now: () => e.clock.now }, Math, Array, Object, JSON, Number, String,
    MaxString: options.noReader ? undefined : MaxString, outlet(index, op, ...args) {
      if (op === 'cmd' && args[0] !== 'uiHello') c.cmd(...args);
    } };
  vm.runInNewContext(options.uiSource || fs.readFileSync(path.join(dir, 'ui.bundle.js'), 'utf8'), ui);
  function paint() {
    if (!e.out[1].length) return;
    for (const [op, ...args] of e.out[1].splice(0)) ui[op](...args);
    ui.paint();
    count.paints++;
    count.blocks += ui.uiLastView ? ui.uiLastView.blocks.length : 0;
  }
  c.init();
  c.cmd('applyRoles', JSON.stringify([{ key: '201', role: 'left' }]));
  e.run(400, 20);
  c.cmd('set', 'previewBeats', options.preview || 8);
  c.cmd('set', 'demoOn', options.demo ? 1 : 0);
  e.set({ loop: 1, loop_start: 0, loop_length: options.beats || 4 });
  e.play(0);
  e.uiHello();
  paint();
  return { e, c, ui, store, paint, count, observers };
}

module.exports = { makeLoopEnv };
