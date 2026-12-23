'use strict';

// 检查构建产物：.amxd 容器结构、patcher JSON 引用完整性、嵌入源码。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');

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

test('产物：dist/YL-Practice.amxd 是合法的 ampf/meta/ptch 容器', () => {
  const buf = fs.readFileSync(path.join(root, 'dist', 'YL-Practice.amxd'));
  const chunks = parseAmxd(buf);
  assert.deepEqual(chunks.map(c => c.field), ['ampf', 'meta', 'ptch']);
  assert.equal(chunks[0].data.toString('ascii'), 'mmmm'); // MIDI Effect
  assert.equal(chunks[1].data.length, 4);
  assert.equal(chunks[2].data[chunks[2].data.length - 1], 0);
  const patcher = JSON.parse(chunks[2].data.subarray(0, chunks[2].data.length - 1).toString('utf8')).patcher;
  assert.equal(patcher.title, 'YL 练琴');
  assert.equal(patcher.openinpresentation, 1);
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

test('产物：构建不引用外部 JS 文件或第三方依赖', () => {
  const core = fs.readFileSync(path.join(root, 'build', 'core.bundle.js'), 'utf8');
  assert.doesNotMatch(core, /require\(/);
  assert.doesNotMatch(core, /node\.script/);
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.devDependencies, undefined);
});

test('ENG-02：产物哈希与当前源码一致，过期产物可被识别（npm test 会先重建）', () => {
  const manifestPath = path.join(root, 'build', 'manifest.json');
  assert.ok(fs.existsSync(manifestPath), '缺少 build/manifest.json：请运行 npm test 重建');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const sha = (rel) => crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
  for (const [rel, expected] of Object.entries(manifest.inputs)) {
    assert.equal(sha(rel), expected, '源码已变更但产物未重建（过期输入 ' + rel + '）：请运行 npm test');
  }
  for (const [rel, expected] of Object.entries(manifest.outputs)) {
    assert.equal(sha(rel), expected, '生成物与清单不一致（可能被手工改动或过期 ' + rel + '）：请运行 npm test');
  }
  assert.equal(fs.statSync(path.join(root, 'dist', 'YL-Practice.amxd')).size, manifest.amxdSize);
  assert.equal(fs.statSync(path.join(root, 'build', 'YL-Practice.maxpat')).isFile(), true);
});
