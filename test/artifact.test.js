'use strict';

// 检查构建产物：.amxd 容器结构、patcher JSON 引用完整性、嵌入源码。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'build', 'manifest.json'), 'utf8'));
const deviceFiles = Object.keys(manifest.outputs).filter(file => file.endsWith('.amxd'));
assert.equal(deviceFiles.length, 1);
assert.match(deviceFiles[0], /^dist\/YL-Practice(?:-LowLatency|-Loop)?\.amxd$/);
const devicePath = path.join(root, deviceFiles[0]);

function parseAmxd(buffer) {
  const chunks = [];
  let i = 0;
  while (i + 8 <= buffer.length) {
    const field = buffer.toString('ascii', i, i + 4);
    const len = buffer.readUInt32LE(i + 4);
    const data = buffer.subarray(i + 8, i + 8 + len);
    chunks.push({ field, data });
    i += 8 + len;
  }
  return chunks;
}

test('产物：本次构建的设备是合法的 ampf/meta/ptch 容器', () => {
  const buf = fs.readFileSync(devicePath);
  const chunks = parseAmxd(buf);
  assert.deepEqual(chunks.map(c => c.field), ['ampf', 'meta', 'ptch']);
  assert.equal(chunks[0].data.toString('ascii'), 'mmmm'); // MIDI Effect
  assert.equal(chunks[1].data.length, 4);
  assert.equal(chunks[2].data[chunks[2].data.length - 1], 0);
  const patcher = JSON.parse(chunks[2].data.subarray(0, chunks[2].data.length - 1).toString('utf8')).patcher;
  assert.deepEqual(patcher, JSON.parse(fs.readFileSync(path.join(root, 'build', 'YL-Practice.maxpat'), 'utf8')).patcher);
  assert.equal(patcher.title, 'YL 练琴');
  assert.equal(patcher.openinpresentation, 1);
  const win = patcher.boxes.find(({ box }) => box.text === 'p 练琴窗').box.patcher;
  assert.equal(win.openinpresentation, 1);
  const boxes = win.boxes.map(({ box }) => box);
  const canvas = boxes.find(b => b.maxclass === 'v8ui');
  assert.deepEqual(boxes.filter(b => b.presentation || !b.hidden), [canvas]);
  assert.equal(canvas.presentation, 1);
  assert.ok(!canvas.hidden);
  assert.deepEqual(canvas.presentation_rect, canvas.patching_rect);
  assert.deepEqual(canvas.presentation_rect, [0, 0, ...win.openrect.slice(2)]);
  assert.ok(win.lines.length && win.lines.every(({ patchline }) => patchline.hidden === 1));
});

test('产物：所有 patchline 端点存在，对象 id 唯一', () => {
  const patcher = JSON.parse(fs.readFileSync(path.join(root, 'build', 'YL-Practice.maxpat'), 'utf8')).patcher;
  function checkPatcher(p) {
    const ids = new Set();
    for (const b of p.boxes) {
      const box = b.box;
      assert.ok(!ids.has(box.id), 'duplicate box id ' + box.id);
      ids.add(box.id);
    }
    for (const l of p.lines) {
      const pl = l.patchline;
      assert.ok(p.boxes.some(b => b.box.id === pl.source[0]), 'missing source ' + pl.source[0]);
      assert.ok(p.boxes.some(b => b.box.id === pl.destination[0]), 'missing dest ' + pl.destination[0]);
    }
    for (const b of p.boxes) {
      if (b.box.patcher) checkPatcher(b.box.patcher);
    }
  }
  checkPatcher(patcher);
});

test('产物：核心与窗口嵌入源码为 v8/v8ui 自包含形式', () => {
  const patcher = JSON.parse(fs.readFileSync(path.join(root, 'build', 'YL-Practice.maxpat'), 'utf8')).patcher;
  const core = patcher.boxes.map(b => b.box).find(b => b.text && b.text.startsWith('v8 '));
  assert.ok(core, 'core v8 box exists');
  assert.equal(core.textfile.embed, 1);
  assert.match(core.textfile.text, /class MidiStreamParser/);
  assert.match(core.textfile.text, /function init\(\)/);

  const win = patcher.boxes.map(b => b.box).find(b => b.patcher);
  assert.equal(win.text, 'p 练琴窗');
  // 子 patcher 必须显式含 [inlet]，否则 pcontrol → p 练琴窗 的 patchcord 会被 Max
  // 以 "patchcord inlet out of range: deleting patchcord" 删除，按钮无法开窗（Live 12.4.3 实测）
  assert.ok(win.patcher.boxes.some(b => b.box.maxclass === 'newobj' && b.box.text === 'inlet'),
    'window subpatcher must expose an explicit inlet for pcontrol');
  const ui = win.patcher.boxes.map(b => b.box).find(b => b.maxclass === 'v8ui');
  assert.ok(ui, 'v8ui box exists');
  assert.equal(ui.textfile.embed, 1);
  assert.match(ui.textfile.text, /function paint\(\)/);
  const setup = win.patcher.boxes.map(b => b.box).find(b => b.maxclass === 'message');
  assert.match(setup.text, /window flags float/);
  assert.match(setup.text, /window flags grow/);
  // Max 的 window size 是全局坐标 left top right bottom（不是 left top width height）
  assert.match(setup.text, /window size 80 70 1200 850/);
});

test('PRD2 产物：metro 仅由核心资格后的消息启动；pattrstorage/窗口握手/设备面板接线完整', () => {
  const patcher = JSON.parse(fs.readFileSync(path.join(root, 'build', 'YL-Practice.maxpat'), 'utf8')).patcher;
  const boxes = patcher.boxes.map(b => b.box);
  const core = boxes.find(b => b.text && b.text.startsWith('v8 '));
  assert.equal(core.text, 'v8 5 1 @embed 1');
  const metro = boxes.find(b => b.text === 'metro 5');
  assert.ok(metro, 'metro 5 exists');
  const lines = patcher.lines.map(l => l.patchline);
  const lineInto = (destId, inlet) => lines.filter(l => l.destination[0] === destId && l.destination[1] === (inlet === undefined ? l.destination[1] : inlet));
  const metroInputs = lineInto(metro.id).map(l => l.source[0]);
  assert.deepEqual(metroInputs, [core.id], '只有核心可用 1/interval/stop 控制 metro，loadbang 不启动高频时钟');
  assert.ok(lines.some(l => l.source[0] === core.id && l.source[1] === 2 && l.destination[0] === metro.id));
  // pattr/pattrstorage：隐藏 Blob 存储；pattr -> prepend ylState -> core；core outlet3 -> pattr。
  const pattr = boxes.find(b => b.text && b.text.startsWith('pattr '));
  const storage = boxes.find(b => b.text && b.text.startsWith('pattrstorage '));
  const prepend = boxes.find(b => b.text === 'prepend ylState');
  assert.ok(pattr && storage && prepend);
  assert.doesNotMatch(pattr.text + ' ' + storage.text, /@save\b/);
  assert.match(storage.text, /@savemode 0/);
  assert.match(storage.text, /parameter_enable 1/);
  assert.equal(storage.saved_object_attributes.parameter_enable, 1);
  assert.equal(storage.saved_attribute_attributes.valueof.parameter_type, 3); // Blob
  assert.equal(storage.saved_attribute_attributes.valueof.parameter_initial_enable, 1);
  assert.ok(lines.some(l => l.source[0] === core.id && l.source[1] === 3 && l.destination[0] === pattr.id));
  assert.ok(lines.some(l => l.source[0] === pattr.id && l.destination[0] === prepend.id));
  assert.ok(lines.some(l => l.source[0] === prepend.id && l.destination[0] === core.id));
  // 设备路由输出和接线
  const routeDev = boxes.find(b => b.text === 'route ylRoute ylDemo ylOpen ylMidiPath');
  assert.ok(routeDev);
  assert.ok(lines.some(l => l.source[0] === core.id && l.source[1] === 4 && l.destination[0] === routeDev.id));
  const pcontrol = boxes.find(b => b.text === 'pcontrol');
  const routeOuts = lines.filter(l => l.source[0] === routeDev.id).map(l => [l.source[1], boxes.find(b => b.id === l.destination[0]).text]);
  assert.deepEqual(routeOuts.find(x => x[0] === 2), [2, 'pcontrol']);
  assert.ok(pcontrol);
  assert.ok(boxes.some(b => b.maxclass === 'live.comment'), '动态状态 label 为原生 live.comment');
  const liveTexts = boxes.filter(b => b.maxclass === 'live.text');
  assert.equal(liveTexts.length, 3);
  assert.deepEqual(liveTexts.map(b => b.text).sort(), ['急停', '打开练琴窗', '示范'].sort());
  assert.ok(!boxes.some(b => (b.text || '').indexOf('M0 ·') >= 0));
  // 原点下发的路由/状态消息
  assert.ok(boxes.some(b => b.text === 'openRequest'));
  assert.ok(boxes.some(b => b.text === 'hostActive 0'));
  assert.ok(boxes.some(b => b.text === 'hostActive 1'));
  assert.ok(boxes.some(b => b.text === 'hostClose'));
  const thisDevice = boxes.find(b => b.text === 'live.thisdevice');
  assert.ok(thisDevice && lines.some(l => l.source[0] === thisDevice.id && l.source[1] === 1));
  // 窗口重新打开/首次载入的 hello 握手
  const win = boxes.find(b => b.maxclass === 'newobj' && b.text === 'p 练琴窗');
  assert.ok(win);
  const winBoxes = win.patcher.boxes.map(b => b.box);
  assert.ok(winBoxes.some(b => b.maxclass === 'message' && b.text === 'uiHello'));
  assert.ok(winBoxes.some(b => b.maxclass === 'v8ui' && /function ylwin/.test(b.textfile.text)));
});

test('产物：构建不引用外部 JS 文件或第三方依赖', () => {
  const core = fs.readFileSync(path.join(root, 'build', 'core.bundle.js'), 'utf8');
  const ui = fs.readFileSync(path.join(root, 'build', 'ui.bundle.js'), 'utf8');
  assert.doesNotMatch(core, /require\(/);
  assert.doesNotMatch(core, /node\.script/);
  assert.doesNotMatch(core, /[ \t]+$/m, '嵌入核心包不得留有行尾空白（git diff --check）');
  assert.doesNotMatch(ui, /[ \t]+$/m, '嵌入界面包不得留有行尾空白（git diff --check）');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});

test('ENG-02：产物哈希与当前源码一致，过期产物可被识别（npm test 会先重建）', () => {
  const manifestPath = path.join(root, 'build', 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), '缺少 build/manifest.json：请运行 npm test 重建');
  const sha = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
  for (const [rel, expected] of Object.entries(manifest.inputs)) {
    assert.equal(sha(rel), expected, '源码已变更但产物未重建（过期输入 ' + rel + '）：请运行 npm test');
  }
  for (const [rel, expected] of Object.entries(manifest.outputs)) {
    assert.equal(sha(rel), expected, '生成物与清单不一致（可能被手工改动或过期 ' + rel + '）：请运行 npm test');
  }
  assert.equal(fs.statSync(devicePath).size, manifest.amxdSize);
  assert.equal(fs.statSync(path.join(root, 'build', 'YL-Practice.maxpat')).isFile(), true);
});
