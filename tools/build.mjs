#!/usr/bin/env node
'use strict';

/*
 * YL 练琴 M4L 设备构建脚本（零第三方依赖）
 *
 * 读取 src/core/engine.js + src/core/max-core.js + src/ui/practice-ui.js，
 * 生成自包含的 build/YL-Practice.maxpat 与 dist/YL-Practice.amxd。
 *
 * .amxd 容器（结构核对自 Live 12 Suite 随附 .amxd 示例与产物静态解析；
 * Live 实例内实际加载结果见 docs/verification.md）：
 *   "ampf" + u32le(4) + "mmmm"             设备类型：MIDI Effect
 *   "meta" + u32le(4) + u32le(0)
 *   "ptch" + u32le(len) + patcher JSON + NUL
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');
const BUILD = path.join(ROOT, 'build');
const DIST = path.join(ROOT, 'dist');

const DEVICE_TITLE = 'YL 练琴';
const DEVICE_FILE = 'YL-Practice';
const APP_VERSION = { major: 9, minor: 1, revision: 4, architecture: 'x64', modernui: 1 };

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function stripNodeOnlyBlocks(src) {
  return src.replace(/\/\* NODE_DEPS_START[\s\S]*?NODE_DEPS_END \*\//g, '');
}

function bundleCore() {
  const parts = [
    ['engine.js', path.join(SRC, 'core', 'engine.js')],
    ['policy.js', path.join(SRC, 'core', 'policy.js')],
    ['score.js', path.join(SRC, 'core', 'score.js')],
    ['scheduler.js', path.join(SRC, 'core', 'scheduler.js')],
    ['judge.js', path.join(SRC, 'core', 'judge.js')],
    ['practice-engine.js', path.join(SRC, 'core', 'practice-engine.js')],
    ['view-model.js', path.join(SRC, 'core', 'view-model.js')],
    ['lom-snapshot.js', path.join(SRC, 'core', 'lom-snapshot.js')],
    ['lom-gateway.js', path.join(SRC, 'core', 'lom-gateway.js')],
  ];
  const glue = read(path.join(SRC, 'core', 'max-core.js'));
  const chunks = [];
  for (const [name, file] of parts) {
    chunks.push('/* ===== ' + name + ' ===== */', stripNodeOnlyBlocks(read(file)), '');
  }
  chunks.push('/* ===== max-core.js ===== */', glue);
  return chunks.join('\n');
}

function bundleUi() {
  const viewModel = read(path.join(SRC, 'core', 'view-model.js'));
  const ui = read(path.join(SRC, 'ui', 'practice-ui.js'));
  return [
    '/* ===== view-model.js (UI 侧共用纯函数) ===== */',
    stripNodeOnlyBlocks(viewModel),
    '',
    '/* ===== practice-ui.js ===== */',
    ui,
  ].join('\n');
}

// ---------- patcher JSON helpers ----------

let nextId = 1;
function resetId() { nextId = 1; }
function newId() { return 'obj-' + (nextId++); }

function newobj(text, rect, extra) {
  return Object.assign({
    id: newId(),
    maxclass: 'newobj',
    text: text,
    numinlets: 1,
    numoutlets: 1,
    outlettype: [''],
    patching_rect: rect,
  }, extra || {});
}

function msgbox(text, rect, extra) {
  return Object.assign({
    id: newId(),
    maxclass: 'message',
    text: text,
    numinlets: 2,
    numoutlets: 1,
    outlettype: [''],
    patching_rect: rect,
  }, extra || {});
}

function commentBox(text, rect, extra) {
  return Object.assign({
    id: newId(),
    maxclass: 'comment',
    text: text,
    numinlets: 1,
    numoutlets: 0,
    patching_rect: rect,
  }, extra || {});
}

function liveComment(text, rect, presRect, extra) {
  return Object.assign({
    id: newId(),
    maxclass: 'live.comment',
    text: text,
    numinlets: 1,
    numoutlets: 0,
    patching_rect: rect,
    presentation: 1,
    presentation_rect: presRect,
    textjustification: 0,
  }, extra || {});
}

function buttonBox(rect, presRect, extra) {
  return Object.assign({
    id: newId(),
    maxclass: 'button',
    numinlets: 1,
    numoutlets: 1,
    outlettype: ['bang'],
    patching_rect: rect,
    presentation: 1,
    presentation_rect: presRect,
  }, extra || {});
}

function embeddedV8(textfile, rect, outlets, inlets) {
  const box = newobj('v8 ' + outlets + ' ' + inlets + ' @embed 1', rect, {
    numinlets: inlets,
    numoutlets: outlets,
    outlettype: new Array(outlets).fill(''),
    saved_object_attributes: { parameter_enable: 0 },
    textfile: {
      filename: 'none',
      flags: 1,
      embed: 1,
      autowatch: 1,
      text: textfile,
    },
  });
  return box;
}

function embeddedV8ui(textfile, rect, w, h) {
  return {
    id: newId(),
    maxclass: 'v8ui',
    filename: 'none',
    numinlets: 1,
    numoutlets: 1,
    outlettype: [''],
    parameter_enable: 0,
    patching_rect: rect,
    textfile: {
      filename: 'none',
      flags: 0,
      embed: 1,
      autowatch: 1,
      text: textfile,
    },
  };
}

function patchline(source, sourceOutlet, dest, destInlet) {
  return {
    patchline: {
      source: [source, sourceOutlet],
      destination: [dest, destInlet],
    },
  };
}

function basePatcher(rect, title, extra) {
  return Object.assign({
    fileversion: 1,
    appversion: APP_VERSION,
    classnamespace: 'box',
    rect: rect,
    openrect: [0.0, 0.0, 0.0, 169.0],
    bglocked: 0,
    openinpresentation: 1,
    default_fontsize: 10.0,
    default_fontface: 0,
    default_fontname: 'Arial',
    gridonopen: 1,
    gridsize: [8.0, 8.0],
    gridsnaponopen: 1,
    objectsnaponopen: 1,
    statusbarvisible: 2,
    toolbarvisible: 1,
    lefttoolbarpinned: 0,
    toptoolbarpinned: 0,
    righttoolbarpinned: 0,
    bottomtoolbarpinned: 0,
    toolbars_unpinned_last_save: 0,
    tallnewobj: 0,
    boxanimatetime: 500,
    enablehscroll: 1,
    enablevscroll: 1,
    devicewidth: 0.0,
    description: '',
    digest: '',
    tags: '',
    style: '',
    subpatcher_template: '',
    title: title,
    boxes: [],
    lines: [],
    dependency_cache: [],
    latency: 0,
    project: {
      version: 1,
      creationdate: 3590052786,
      modificationdate: 3590052786,
      viewrect: [0.0, 0.0, 300.0, 500.0],
      autoorganize: 1,
      hideprojectwindow: 1,
      showdependencies: 1,
      autolocalize: 0,
      contents: { patchers: {} },
      layout: {},
      searchpath: {},
      detailsvisible: 0,
      amxdtype: 1835887981,
      readonly: 0,
      devpathtype: 0,
      devpath: '.',
      sortmode: 0,
      viewmode: 0,
    },
    autosave: 0,
  }, extra || {});
}

function buildWindowPatcher(uiCode) {
  const patcher = basePatcher([0.0, 0.0, 1120.0, 780.0], '练琴窗', {
    openinpresentation: 0,
    devicewidth: 0.0,
    toolbarvisible: 0,
    statusbarvisible: 0,
    enablehscroll: 0,
    enablevscroll: 0,
    assistshowspatchername: 0,
    bgcolor: [0.09, 0.10, 0.12, 1.0],
  });
  const v8ui = embeddedV8ui(uiCode, [0.0, 0.0, 1120.0, 780.0]);
  const inlet = newobj('inlet', [20.0, 750.0, 40.0, 22.0]);
  const rUi = newobj('r ---yl_ui', [20.0, 790.0, 90.0, 22.0]);
  const loadbang = newobj('loadbang', [20.0, 830.0, 60.0, 22.0]);
  const setup = msgbox(
    'window flags float, window flags grow, window size 80 70 1200 850, window exec',
    [100.0, 830.0, 380.0, 22.0]
  );
  const thispatcher = newobj('thispatcher', [500.0, 830.0, 80.0, 22.0]);
  const sCmd = newobj('s ---yl_cmd', [120.0, 790.0, 90.0, 22.0]);

  patcher.boxes = [
    { box: inlet }, { box: v8ui }, { box: rUi }, { box: loadbang }, { box: setup }, { box: thispatcher }, { box: sCmd },
  ];
  patcher.lines = [
    patchline(rUi.id, 0, v8ui.id, 0),
    patchline(v8ui.id, 0, sCmd.id, 0),
    patchline(loadbang.id, 0, setup.id, 0),
    patchline(setup.id, 0, thispatcher.id, 0),
  ];
  return patcher;
}

function buildDevicePatcher(coreCode, uiCode) {
  resetId();
  const patcher = basePatcher([60.0, 80.0, 860.0, 640.0], DEVICE_TITLE, {
    openinpresentation: 1,
    devicewidth: 236.0,
    description: '看谱、听示范、分手跟练的 Max for Live 练琴 MIDI 效果器',
  });

  // --- non-presentation DSP/MIDI graph ---
  const midiin = newobj('midiin', [40.0, 60.0, 50.0, 22.0], { outlettype: ['int'], numoutlets: 1 });
  const core = embeddedV8(coreCode, [160.0, 60.0, 180.0, 22.0], 2, 1);
  const midiout = newobj('midiout', [420.0, 60.0, 54.0, 22.0], { numinlets: 1, numoutlets: 0, outlettype: [] });
  const sUi = newobj('s ---yl_ui', [420.0, 100.0, 90.0, 22.0], { numinlets: 1, numoutlets: 0, outlettype: [] });
  const metro = newobj('metro 5', [160.0, 110.0, 70.0, 22.0], { numinlets: 2, numoutlets: 1, outlettype: ['bang'] });
  const startMsg = msgbox('1', [40.0, 110.0, 40.0, 22.0]);
  const loadbang = newobj('loadbang', [40.0, 150.0, 56.0, 22.0], { outlettype: ['bang'] });
  const thisDevice = newobj('live.thisdevice', [160.0, 150.0, 86.0, 22.0], {
    numinlets: 1, numoutlets: 3, outlettype: ['bang', 'int', 'int'],
  });
  const initMsg = msgbox('init', [260.0, 150.0, 40.0, 22.0]);
  const rCmd = newobj('r ---yl_cmd', [340.0, 190.0, 90.0, 22.0], { numinlets: 0, numoutlets: 1 });
  // --- window opening chain ---
  const openMsg = msgbox('open', [40.0, 240.0, 46.0, 22.0]);
  const pcontrol = newobj('pcontrol', [110.0, 240.0, 58.0, 22.0]);
  const windowPatcher = buildWindowPatcher(uiCode);
  const winBox = {
    id: newId(),
    maxclass: 'newobj',
    text: 'p 练琴窗',
    numinlets: 1,
    numoutlets: 0,
    outlettype: [],
    patching_rect: [190.0, 240.0, 90.0, 22.0],
    saved_object_attributes: { description: '', digest: '', globalpatchername: '', tags: '' },
    patcher: windowPatcher,
  };

  // --- presentation (compact device panel) ---
  const title = liveComment('YL 练琴', [300.0, 20.0, 120.0, 20.0], [14.0, 10.0, 130.0, 20.0]);
  const openLabel = liveComment('练琴窗', [300.0, 52.0, 120.0, 20.0], [56.0, 46.0, 130.0, 20.0]);
  const openBtn = buttonBox([40.0, 320.0, 28.0, 28.0], [14.0, 42.0, 30.0, 30.0]);
  const hint = liveComment('M0 · 直通 / 浮窗 / LOM 轮询', [300.0, 82.0, 220.0, 18.0], [14.0, 80.0, 210.0, 18.0]);

  patcher.boxes = [midiin, core, midiout, sUi, metro, startMsg, loadbang, thisDevice, initMsg, rCmd,
    openMsg, pcontrol, winBox, title, openLabel, openBtn, hint].map(function (b) { return { box: b }; });

  patcher.lines = [
    patchline(midiin.id, 0, core.id, 0),
    patchline(core.id, 0, midiout.id, 0),
    patchline(core.id, 1, sUi.id, 0),
    patchline(loadbang.id, 0, startMsg.id, 0),
    patchline(startMsg.id, 0, metro.id, 0),
    patchline(metro.id, 0, core.id, 0),
    patchline(thisDevice.id, 0, initMsg.id, 0),
    patchline(initMsg.id, 0, core.id, 0),
    patchline(rCmd.id, 0, core.id, 0),
    patchline(openBtn.id, 0, openMsg.id, 0),
    patchline(openMsg.id, 0, pcontrol.id, 0),
    patchline(pcontrol.id, 0, winBox.id, 0),
  ];

  return patcher;
}

// ---------- amxd container ----------

function writeAmxd(file, patcher) {
  const json = Buffer.from(JSON.stringify({ patcher: patcher }, null, '\t') + '\n', 'utf8');
  const chunks = [];
  function chunk(field, data) {
    const head = Buffer.alloc(8);
    head.write(field, 0, 4, 'ascii');
    head.writeUInt32LE(data.length, 4);
    chunks.push(head, data);
  }
  chunk('ampf', Buffer.from('mmmm', 'ascii'));
  const meta = Buffer.alloc(4);
  meta.writeUInt32LE(0, 0);
  chunk('meta', meta);
  const ptch = Buffer.concat([json, Buffer.from([0])]);
  chunk('ptch', ptch);
  fs.writeFileSync(file, Buffer.concat(chunks));
}

function sha256File(rel) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(ROOT, rel))).digest('hex');
}

function listFiles(dir, endPattern) {
  const out = [];
  for (const name of fs.readdirSync(path.join(ROOT, dir)).sort()) {
    if (endPattern.test(name)) out.push(dir + '/' + name);
  }
  return out;
}

function main() {
  fs.mkdirSync(BUILD, { recursive: true });
  fs.mkdirSync(DIST, { recursive: true });

  const coreCode = bundleCore();
  const uiCode = bundleUi();
  fs.writeFileSync(path.join(BUILD, 'core.bundle.js'), coreCode);
  fs.writeFileSync(path.join(BUILD, 'ui.bundle.js'), uiCode);

  const patcher = buildDevicePatcher(coreCode, uiCode);
  const maxpat = JSON.stringify({ patcher: patcher }, null, '\t') + '\n';
  fs.writeFileSync(path.join(BUILD, DEVICE_FILE + '.maxpat'), maxpat);

  const amxdPath = path.join(DIST, DEVICE_FILE + '.amxd');
  writeAmxd(amxdPath, patcher);

  // 新鲜度清单（ENG-02）：源与生成物哈希绑定，测试可识别过期产物；npm test 会先重建
  const inputs = []
    .concat(listFiles('src/core', /\.js$/))
    .concat(listFiles('src/ui', /\.js$/))
    .concat(['tools/build.mjs', 'package.json']);
  const outputs = [
    'build/core.bundle.js', 'build/ui.bundle.js',
    'build/' + DEVICE_FILE + '.maxpat', 'dist/' + DEVICE_FILE + '.amxd',
  ];
  const inputHashes = {};
  const outputHashes = {};
  for (const f of inputs) inputHashes[f] = sha256File(f);
  for (const f of outputs) outputHashes[f] = sha256File(f);
  const manifest = {
    schema: 1,
    inputs: inputHashes,
    outputs: outputHashes,
    amxdSize: fs.statSync(amxdPath).size,
    maxpatChars: maxpat.length,
  };
  fs.writeFileSync(path.join(BUILD, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  console.log('built', path.relative(ROOT, path.join(BUILD, DEVICE_FILE + '.maxpat')),
    '(' + maxpat.length + ' bytes)');
  console.log('built', path.relative(ROOT, amxdPath), '(' + fs.statSync(amxdPath).size + ' bytes)');
}

main();
