#!/usr/bin/env node
'use strict';

/*
 * YL 练琴 M4L 设备构建脚本（零第三方依赖）
 *
 * 读取 src/core/engine.js + src/core/max-core.js + src/ui/practice-ui.js，
 * 生成自包含的 build/YL-Practice.maxpat 与 dist/YL-Practice.amxd。
 *
 * .amxd 容器（结构核对自 Live 12 Suite 随附 .amxd 示例与产物静态解析；
 * Live 实例内实际加载结果见 docs/01-m4l-practice-device/verification.md）：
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
const suffix = process.argv.includes('--loop') ? '-Loop' : (process.argv.includes('--candidate') ? '-LowLatency' : '');
const AMXD_FILE = DEVICE_FILE + suffix + '.amxd';
const APP_VERSION = { major: 9, minor: 1, revision: 4, architecture: 'x64', modernui: 1 };

function read(file) {
  return fs.readFileSync(file, 'utf8');
}

function stripNodeOnlyBlocks(src) {
  // 整行（含缩进和换行）去除 Node 单测依赖块，避免嵌入包留下行尾空白。
  return src.replace(/^[ \t]*\/\* NODE_DEPS_START[\s\S]*?NODE_DEPS_END \*\/[ \t]*\r?\n?/gm, '');
}

function bundleCore() {
  const parts = [
    ['engine.js', path.join(SRC, 'core', 'engine.js')],
    ['policy.js', path.join(SRC, 'core', 'policy.js')],
    ['settings-state.js', path.join(SRC, 'core', 'settings-state.js')],
    ['score.js', path.join(SRC, 'core', 'score.js')],
    ['target-index.js', path.join(SRC, 'core', 'target-index.js')],
    ['score-sync.js', path.join(SRC, 'core', 'score-sync.js')],
    ['scheduler.js', path.join(SRC, 'core', 'scheduler.js')],
    ['judge.js', path.join(SRC, 'core', 'judge.js')],
    ['practice-engine.js', path.join(SRC, 'core', 'practice-engine.js')],
    ['runtime-guard.js', path.join(SRC, 'core', 'runtime-guard.js')],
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

function liveText(text, rect, presRect, mode, extra) {
  return Object.assign({
    id: newId(),
    maxclass: 'live.text',
    mode: mode === 1 ? 1 : 0,
    text: text,
    texton: text,
    numinlets: 1,
    numoutlets: 2,
    outlettype: ['', ''],
    patching_rect: rect,
    presentation: 1,
    presentation_rect: presRect,
    parameter_enable: 0,
    fontsize: 12.0,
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

function embeddedV8ui(textfile, rect) {
  return {
    id: newId(),
    maxclass: 'v8ui',
    filename: 'none',
    numinlets: 1,
    numoutlets: 1,
    outlettype: [''],
    parameter_enable: 0,
    patching_rect: rect,
    presentation: 1,
    presentation_rect: rect.slice(),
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
  // 只定义首次打开的尺寸。之后由 v8ui 跟随宿主窗口，不能反向重设窗口大小。
  const [left, top, width, height] = [80, 70, 1120, 780];
  const patcher = basePatcher([0, 0, width, height], '练琴窗', {
    openinpresentation: 1,
    openrect: [left, top, width, height],
    devicewidth: 0.0,
    toolbarvisible: 0,
    statusbarvisible: 0,
    enablehscroll: 0,
    enablevscroll: 0,
    assistshowspatchername: 0,
    bgcolor: [0.09, 0.10, 0.12, 1.0],
  });
  const v8ui = embeddedV8ui(uiCode, [0, 0, width, height]);
  const inlet = newobj('inlet', [600.0, 790.0, 40.0, 22.0]);
  const rUi = newobj('r ---yl_ui', [20.0, 790.0, 90.0, 22.0]);
  const loadbang = newobj('loadbang', [20.0, 830.0, 60.0, 22.0]);
  const setup = msgbox(
    `window flags float, window flags grow, window size ${left} ${top} ${left + width} ${top + height}, window exec`,
    [100.0, 830.0, 380.0, 22.0]
  );
  const thispatcher = newobj('thispatcher', [500.0, 830.0, 80.0, 22.0]);
  const sCmd = newobj('s ---yl_cmd', [120.0, 790.0, 90.0, 22.0]);
  const uiHelloMsg = msgbox('uiHello', [100.0, 870.0, 120.0, 22.0]);

  patcher.boxes = [
    { box: inlet }, { box: v8ui }, { box: rUi }, { box: loadbang }, { box: setup }, { box: thispatcher }, { box: sCmd }, { box: uiHelloMsg },
  ];
  patcher.lines = [
    patchline(rUi.id, 0, v8ui.id, 0),
    patchline(v8ui.id, 0, sCmd.id, 0),
    patchline(loadbang.id, 0, setup.id, 0),
    patchline(setup.id, 0, thispatcher.id, 0),
    patchline(loadbang.id, 0, uiHelloMsg.id, 0),
    patchline(uiHelloMsg.id, 0, sCmd.id, 0),
  ];
  // Presentation 只包含画布。即使宿主按锁定的补丁视图重开，也隐藏内部对象与接线。
  for (const { box } of patcher.boxes) {
    if (box !== v8ui) box.hidden = 1;
  }
  for (const { patchline } of patcher.lines) patchline.hidden = 1;
  return patcher;
}

function buildDevicePatcher(coreCode, uiCode) {
  resetId();
  const patcher = basePatcher([60.0, 80.0, 860.0, 640.0], DEVICE_TITLE, {
    openinpresentation: 1,
    devicewidth: 164.0,
    description: '看谱、听示范、分手跟练的 Max for Live 练琴 MIDI 效果器',
  });

  // --- non-presentation DSP/MIDI graph ---
  const midiin = newobj('midiin', [40.0, 60.0, 50.0, 22.0], { outlettype: ['int'], numoutlets: 1 });
  const core = embeddedV8(coreCode, [160.0, 60.0, 180.0, 22.0], 5, 1);
  const midiout = newobj('midiout', [420.0, 60.0, 54.0, 22.0], { numinlets: 1, numoutlets: 0, outlettype: [] });
  // gate 1：先直达 midiout，再把带标记的副本送往判定；gate 2：示范/伴弹需要同音仲裁。
  // 进入仲裁立即生效，退出等下一个显式状态字节，避免 running status 接到自动音后面。
  const pair = { numinlets: 1, numoutlets: 2, outlettype: ['int', 'int'] };
  const dispatch = newobj('t i i', [40, 410, 45, 22], pair);
  const status = newobj('split 128 247', [120, 410, 88, 22], { ...pair, numinlets: 3 });
  const recall = newobj('t b', [225, 410, 35, 22], { numinlets: 1, numoutlets: 1, outlettype: ['bang'] });
  const mode = newobj('i 1', [280, 410, 35, 22], { numinlets: 2, numoutlets: 1, outlettype: ['int'] });
  const immediate = newobj('split 2 2', [350, 410, 62, 22], { ...pair, numinlets: 3 });
  const request = newobj('t i i', [440, 410, 45, 22], pair);
  const pathGate = newobj('gate 2 1', [40, 455, 60, 22], { numinlets: 2, numoutlets: 2, outlettype: ['', ''] });
  const direct = newobj('t i i', [40, 500, 45, 22], pair);
  const observe = newobj('prepend ylObserved', [120, 500, 145, 22], { numinlets: 1, numoutlets: 1 });
  const sUi = newobj('s ---yl_ui', [420.0, 100.0, 90.0, 22.0], { numinlets: 1, numoutlets: 0, outlettype: [] });
  const metro = newobj('metro 5', [160.0, 110.0, 70.0, 22.0], { numinlets: 2, numoutlets: 1, outlettype: ['bang'] });
  const thisDevice = newobj('live.thisdevice', [160.0, 150.0, 86.0, 22.0], {
    numinlets: 1, numoutlets: 3, outlettype: ['bang', 'int', 'int'],
  });
  const initMsg = msgbox('init', [260.0, 150.0, 40.0, 22.0]);
  const enabledSel = newobj('select 0 1', [80.0, 190.0, 70.0, 22.0], { numinlets: 1, numoutlets: 2, outlettype: ['bang', 'bang'] });
  const hostOffMsg = msgbox('hostActive 0', [40.0, 225.0, 90.0, 22.0]);
  const hostOnMsg = msgbox('hostActive 1', [145.0, 225.0, 90.0, 22.0]);
  const closeBang = newobj('closebang', [260.0, 225.0, 80.0, 22.0]);
  const hostCloseMsg = msgbox('hostClose', [360.0, 225.0, 90.0, 22.0]);
  const rCmd = newobj('r ---yl_cmd', [340.0, 190.0, 90.0, 22.0], { numinlets: 0, numoutlets: 1 });

  // Persisted state: pattrstorage is a Stored Only Blob parameter in Live;
  // it stores the pattr dictionary/symbol state, not live notes or animation state.
  const pattr = newobj('pattr yl_state @autorestore 1', [40.0, 270.0, 180.0, 22.0], {
    numinlets: 1, numoutlets: 2, outlettype: ['', ''],
  });
  const pattrStorage = newobj('pattrstorage yl_store @parameter_enable 1 @autorestore 1 @savemode 0', [40.0, 305.0, 280.0, 22.0], {
    numinlets: 1, numoutlets: 2, outlettype: ['', ''],
    saved_object_attributes: { parameter_enable: 1, parameter_mappable: 0, client_rect: [4, 44, 358, 172], storage_rect: [583, 69, 1034, 197] },
    // Live 生成的 Blob 参数形态：Initial Enable + pattrstorage initial blob；Stored Only/不可见。
    saved_attribute_attributes: {
      valueof: {
        parameter_initial: [{ pattrstorage: { name: 'yl_store', slots: {} } }],
        parameter_initial_enable: 1,
        parameter_invisible: 1,
        parameter_longname: 'YL 状态',
        parameter_shortname: 'YL 状态',
        parameter_modmode: 0,
        parameter_type: 3,
      },
    },
  });
  const prependState = newobj('prepend ylState', [260.0, 270.0, 130.0, 22.0], { numinlets: 1, numoutlets: 1 });

  // Device-panel routing: core outlet 4 -> ylRoute/ylDemo/ylOpen.
  const routeDev = newobj('route ylRoute ylDemo ylOpen ylMidiPath', [40.0, 350.0, 270.0, 22.0], {
    numinlets: 1, numoutlets: 5, outlettype: ['', '', '', '', ''],
  });

  // --- window opening chain ---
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

  // --- presentation (compact native device panel; theme follows Live) ---
  const openBtn = liveText('打开练琴窗', [640.0, 20.0, 120.0, 32.0], [12, 14, 140, 36], 0, { rounded: 18, fontsize: 14 });
  const demoBtn = liveText('示范', [640.0, 60.0, 46.0, 28.0], [12, 60, 66, 28], 1, { rounded: 14 });
  const panicBtn = liveText('急停', [640.0, 100.0, 46.0, 28.0], [86, 60, 66, 28], 0, { rounded: 14 });
  const routeLabel = liveComment('', [640.0, 140.0, 220.0, 22.0], [8, 96, 148, 40], { fontsize: 11 });
  const openMsg = msgbox('openRequest', [700.0, 200.0, 120.0, 22.0]);
  const demoMsg = msgbox('devDemo $1', [640.0, 60.0, 120.0, 22.0]);
  const panicMsg = msgbox('cmd panic', [640.0, 100.0, 120.0, 22.0]);

  patcher.boxes = [midiin, core, midiout, sUi, metro, thisDevice, initMsg,
    dispatch, status, recall, mode, immediate, request, pathGate, direct, observe,
    enabledSel, hostOffMsg, hostOnMsg, closeBang, hostCloseMsg, rCmd,
    pattr, pattrStorage, prependState, routeDev, pcontrol, winBox,
    openBtn, demoBtn, panicBtn, routeLabel, openMsg, demoMsg, panicMsg].map(function (b) { return { box: b }; });

  patcher.lines = [
    patchline(midiin.id, 0, dispatch.id, 0),
    patchline(dispatch.id, 1, status.id, 0),
    patchline(status.id, 0, recall.id, 0),
    patchline(recall.id, 0, mode.id, 0),
    patchline(mode.id, 0, pathGate.id, 0),
    patchline(routeDev.id, 3, request.id, 0),
    patchline(request.id, 1, mode.id, 1),
    patchline(request.id, 0, immediate.id, 0),
    patchline(immediate.id, 0, pathGate.id, 0),
    patchline(dispatch.id, 0, pathGate.id, 1),
    patchline(pathGate.id, 0, direct.id, 0),
    patchline(direct.id, 1, midiout.id, 0),
    patchline(direct.id, 0, observe.id, 0),
    patchline(observe.id, 0, core.id, 0),
    patchline(pathGate.id, 1, core.id, 0),
    patchline(core.id, 0, midiout.id, 0),
    patchline(core.id, 1, sUi.id, 0),
    patchline(core.id, 2, metro.id, 0),
    patchline(metro.id, 0, core.id, 0),
    patchline(core.id, 3, pattr.id, 0),
    patchline(pattr.id, 0, prependState.id, 0),
    patchline(prependState.id, 0, core.id, 0),
    patchline(core.id, 4, routeDev.id, 0),
    patchline(routeDev.id, 0, routeLabel.id, 0),
    patchline(routeDev.id, 1, demoBtn.id, 0),
    patchline(routeDev.id, 2, pcontrol.id, 0),
    patchline(thisDevice.id, 0, initMsg.id, 0),
    patchline(initMsg.id, 0, core.id, 0),
    patchline(thisDevice.id, 1, enabledSel.id, 0),
    patchline(enabledSel.id, 0, hostOffMsg.id, 0),
    patchline(enabledSel.id, 1, hostOnMsg.id, 0),
    patchline(hostOffMsg.id, 0, core.id, 0),
    patchline(hostOnMsg.id, 0, core.id, 0),
    patchline(closeBang.id, 0, hostCloseMsg.id, 0),
    patchline(hostCloseMsg.id, 0, core.id, 0),
    patchline(rCmd.id, 0, core.id, 0),
    patchline(openBtn.id, 0, openMsg.id, 0),
    patchline(openMsg.id, 0, core.id, 0),
    patchline(demoBtn.id, 0, demoMsg.id, 0),
    patchline(demoMsg.id, 0, core.id, 0),
    patchline(panicBtn.id, 0, panicMsg.id, 0),
    patchline(panicMsg.id, 0, core.id, 0),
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

  const amxdPath = path.join(DIST, AMXD_FILE);
  writeAmxd(amxdPath, patcher);

  // 新鲜度清单（ENG-02）：源与生成物哈希绑定，测试可识别过期产物；npm test 会先重建
  const inputs = []
    .concat(listFiles('src/core', /\.js$/))
    .concat(listFiles('src/ui', /\.js$/))
    .concat(['tools/build.mjs', 'package.json']);
  const outputs = [
    'build/core.bundle.js', 'build/ui.bundle.js',
    'build/' + DEVICE_FILE + '.maxpat', 'dist/' + AMXD_FILE,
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
