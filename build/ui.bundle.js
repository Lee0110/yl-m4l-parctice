/* ===== view-model.js (UI 侧共用纯函数) ===== */
'use strict';

/*
 * 练琴窗纯视图模型（M1）：键盘几何、瀑布音块、循环预览、越界提示。
 * 不依赖 Max/mgraphics，输出可直接绘制的坐标与标签；v8ui 只负责画。
 *
 * 坐标约定（mgraphics 同向）：原点左上，x 向右，y 向下。
 * 瀑布纵轴以四分音符拍为单位：拍位越大越靠上（未来在上方），
 * 音块下沿 = 起音，上沿 = 结束时值；判定线 = 键盘上沿。
 */

var PRACTICE_LOW_KEY = 36;   // C2
var PRACTICE_HIGH_KEY = 84;  // C6
var WHITE_PCS = [0, 2, 4, 5, 7, 9, 11];
var BLACK_PCS = [1, 3, 6, 8, 10];
var PITCH_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

function vmNoteName(pitch) {
  var p = Math.max(0, Math.min(127, Math.round(pitch)));
  return PITCH_NAMES[p % 12] + (Math.floor(p / 12) - 1);
}

function isBlackKey(pitch) {
  return BLACK_PCS.indexOf(((pitch % 12) + 12) % 12) >= 0;
}

function roleGlyph(role) {
  if (role === 'left') return 'L';
  if (role === 'right') return 'R';
  return '';
}

/*
 * 49 键 C2–C6 键盘几何。
 * 返回 { whiteKeys, blackKeys, keysByPitch, totalWhites, totalBlacks }
 */
function buildKeyboardLayout(x, y, width, height) {
  var low = PRACTICE_LOW_KEY;
  var high = PRACTICE_HIGH_KEY;
  var whitePitches = [];
  for (var p = low; p <= high; p++) {
    if (!isBlackKey(p)) whitePitches.push(p);
  }
  var unit = width / whitePitches.length;
  var blackW = unit * 0.62;
  var blackH = height * 0.62;
  var whiteKeys = [];
  var blackKeys = [];
  var keysByPitch = {};
  var whiteIndexBefore = 0;
  for (var pp = low; pp <= high; pp++) {
    if (!isBlackKey(pp)) {
      var wk = {
        pitch: pp, name: vmNoteName(pp), black: false,
        x: x + whiteIndexBefore * unit, y: y, w: unit, h: height, whiteIndex: whiteIndexBefore,
      };
      whiteKeys.push(wk);
      keysByPitch[pp] = wk;
      whiteIndexBefore++;
    } else {
      var bk = {
        pitch: pp, name: vmNoteName(pp), black: true,
        x: x + whiteIndexBefore * unit - blackW / 2, y: y, w: blackW, h: blackH,
        whiteIndex: whiteIndexBefore,
      };
      blackKeys.push(bk);
      keysByPitch[pp] = bk;
    }
  }
  return {
    x: x, y: y, width: width, height: height,
    unit: unit, whiteKeys: whiteKeys, blackKeys: blackKeys, keysByPitch: keysByPitch,
    totalWhites: whiteKeys.length, totalBlacks: blackKeys.length,
  };
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function vmTruthy(v) {
  return v === true || v === 1 || v === '1';
}

/*
 * 生成显示用目标出现（含循环预览的视觉重复副本；副本只用于显示，不产生事件）。
 * loop: { enabled, start, end }
 */
function buildDisplayOccurrences(targets, currentBeat, previewBeats, loop) {
  var out = [];
  var previewEnd = currentBeat + previewBeats;
  var loopOn = !!(loop && vmTruthy(loop.enabled) && loop.end - loop.start > 1e-9
    && currentBeat >= loop.start - 1e-9 && currentBeat < loop.end - 1e-9);
  var i, t;
  if (!loopOn) {
    for (i = 0; i < targets.length; i++) {
      t = targets[i];
      if (!t) continue;
      out.push({
        id: t.id, visualId: t.id, pitch: t.pitch, role: t.role,
        velocity: t.velocity, onsetBeat: t.onsetBeat, endBeat: t.endBeat,
        roundIndex: 0, isPreviewCopy: false,
      });
    }
    return { occurrences: out, loopActive: false, loopMarkers: [], loopInfo: null };
  }

  var loopStart = loop.start;
  var loopEnd = loop.end;
  var len = loopEnd - loopStart;
  var maxRounds = Math.min(64, Math.ceil(previewBeats / len) + 1);
  var markers = [];
  for (var k = 0; k <= maxRounds; k++) {
    var boundary = loopEnd + k * len;
    if (boundary >= currentBeat - 1e-9 && boundary <= previewEnd + 1e-9) {
      markers.push({ beat: boundary, round: k, nextBeat: loopStart + k * len });
    }
  }
  for (i = 0; i < targets.length; i++) {
    t = targets[i];
    if (!t) continue;
    if (t.onsetBeat < loopStart - 1e-9 || t.onsetBeat >= loopEnd - 1e-9) continue;
    var baseEnd = Math.min(t.endBeat, loopEnd); // 跨右边界在循环边界裁断
    if (!(baseEnd > t.onsetBeat + 1e-9)) continue;
    for (var r = 0; r < maxRounds; r++) {
      var vOnset = t.onsetBeat + r * len;
      var vEnd = baseEnd + r * len;
      if (vEnd <= currentBeat + 1e-9) continue; // 已结束的过去轮次不显示
      if (vOnset >= previewEnd - 1e-9) break;   // 后续轮次更远，跳出
      out.push({
        id: t.id,
        visualId: r === 0 ? t.id : (t.id + '@r' + r),
        pitch: t.pitch, role: t.role, velocity: t.velocity,
        onsetBeat: vOnset, endBeat: vEnd,
        roundIndex: r, isPreviewCopy: r > 0,
        baseOnsetBeat: t.onsetBeat, baseEndBeat: baseEnd,
      });
    }
  }
  return {
    occurrences: out, loopActive: true, loopMarkers: markers,
    loopInfo: { start: loopStart, end: loopEnd, length: len },
  };
}

/*
 * 构建练琴窗练习区（瀑布 + 键盘）视图。
 *
 * input: {
 *   x, y, width, height,          // 练习区外框（不含窗口自绘标题/状态栏）
 *   currentBeat, previewBeats,    // 当前拍位、预览拍数（4/8/16）
 *   targets,                      // 当前手部模式可见的目标出现列表
 *   loop: {enabled,start,end},    // Live Arrangement loop 状态
 *   livePitches: [60,64]          // 现场仍按住的音高（实按层；不含示范）
 * }
 *
 * 返回视图状态，供 v8ui paint() 直接绘制。
 */
function buildPracticeView(input) {
  var x = Number(input.x) || 0;
  var y = Number(input.y) || 0;
  var width = Math.max(1, Number(input.width) || 1);
  var height = Math.max(1, Number(input.height) || 1);
  var currentBeat = Number(input.currentBeat);
  if (!isFinite(currentBeat)) currentBeat = 0;
  var previewBeats = Number(input.previewBeats);
  if (!(previewBeats > 0)) previewBeats = 8;
  var targets = input.targets || [];
  var liveSet = {};
  var liveList = input.livePitches || [];
  for (var li = 0; li < liveList.length; li++) liveSet[liveList[li]] = true;

  var keyboardHeight = Math.round(clamp(height * 0.24, 96, 196));
  var keyboardY = y + height - keyboardHeight;
  var waterfallTop = y;
  var judgementY = keyboardY;
  var waterfallHeight = Math.max(1, judgementY - waterfallTop);
  var ppb = waterfallHeight / previewBeats; // 每拍像素

  var keyboard = buildKeyboardLayout(x, keyboardY, width, keyboardHeight);
  // 按键状态附加：live 实按层、以及可见目标出现过的角色（描边用）
  var keyTargetRoles = {};
  for (var kp in keyboard.keysByPitch) {
    if (!Object.prototype.hasOwnProperty.call(keyboard.keysByPitch, kp)) continue;
    var key = keyboard.keysByPitch[kp];
    var pitchNum = key.pitch;
    key.live = !!liveSet[pitchNum];
    key.targetRoles = [];
    keyTargetRoles[pitchNum] = [];
  }

  var disp = buildDisplayOccurrences(targets, currentBeat, previewBeats, input.loop || null);
  var occurrences = disp.occurrences;
  var blocks = [];
  var outOfRange = {};
  for (var i = 0; i < occurrences.length; i++) {
    var occ = occurrences[i];
    var keyRect = keyboard.keysByPitch[occ.pitch];
    // 拍位视窗裁剪：已结束或还没进入预览窗口的目标不显示
    if (occ.endBeat <= currentBeat + 1e-9) continue;
    if (occ.onsetBeat >= currentBeat + previewBeats - 1e-9) continue;
    if (!keyRect) {
      // 超出 C2–C6：仅记录方向和音名提示（同样受可见拍位窗口约束）
      var direction = occ.pitch < PRACTICE_LOW_KEY ? 'below' : 'above';
      var hintKey = direction + ':' + occ.pitch;
      if (!outOfRange[hintKey]) {
        outOfRange[hintKey] = {
          pitch: occ.pitch, name: vmNoteName(occ.pitch), direction: direction,
          role: occ.role, onsetBeat: occ.onsetBeat, isPreviewCopy: occ.isPreviewCopy,
        };
      }
      continue;
    }
    // 屏幕 y：起音下沿 = judgementY - (onset - currentBeat)*ppb；
    // 结束时值上沿 = judgementY - (end - currentBeat)*ppb（结束越晚越靠上）。
    var yBottom = judgementY - (occ.onsetBeat - currentBeat) * ppb;
    var yTop = judgementY - (occ.endBeat - currentBeat) * ppb;
    var drawTop = Math.max(yTop, waterfallTop);
    var drawBottom = Math.min(yBottom, judgementY);
    if (drawBottom - drawTop <= 0.25) continue; // 被视窗上/下沿裁没
    var inset = keyRect.black ? 1 : 1.5;
    blocks.push({
      id: occ.id, visualId: occ.visualId, pitch: occ.pitch, role: occ.role,
      velocity: occ.velocity,
      onsetBeat: occ.onsetBeat, endBeat: occ.endBeat,
      isPreviewCopy: occ.isPreviewCopy, roundIndex: occ.roundIndex,
      x: keyRect.x + inset, y: drawTop, w: Math.max(1, keyRect.w - inset * 2), h: drawBottom - drawTop,
      clippedTop: yTop < waterfallTop - 0.01,
      clippedBottom: yBottom > judgementY + 0.01,
      glyph: roleGlyph(occ.role),
      keyBlack: keyRect.black,
    });
    if (keyRect.targetRoles.indexOf(occ.role) < 0) keyRect.targetRoles.push(occ.role);
  }

  var loopMarkers = [];
  for (var m = 0; m < disp.loopMarkers.length; m++) {
    var lm = disp.loopMarkers[m];
    var my = judgementY - (lm.beat - currentBeat) * ppb;
    if (my < waterfallTop - 0.5 || my > judgementY + 0.5) continue;
    loopMarkers.push({ beat: lm.beat, nextBeat: lm.nextBeat, round: lm.round, y: clamp(my, waterfallTop, judgementY) });
  }

  var hintList = Object.keys(outOfRange).map(function (k) { return outOfRange[k]; });
  hintList.sort(function (a, b) {
    if (a.direction !== b.direction) return a.direction < b.direction ? -1 : 1;
    return a.pitch - b.pitch;
  });
  var belowHints = hintList.filter(function (h) { return h.direction === 'below'; });
  var aboveHints = hintList.filter(function (h) { return h.direction === 'above'; });

  return {
    bounds: { x: x, y: y, width: width, height: height },
    waterfall: { top: waterfallTop, bottom: judgementY, height: waterfallHeight, pixelsPerBeat: ppb },
    keyboard: keyboard,
    keyboardY: keyboardY,
    keyboardHeight: keyboardHeight,
    judgementY: judgementY,
    currentBeat: currentBeat,
    previewBeats: previewBeats,
    blocks: blocks,
    loopActive: disp.loopActive,
    loopInfo: disp.loopInfo,
    loopMarkers: loopMarkers,
    outOfRangeHints: hintList,
    outOfRangeBelow: belowHints,
    outOfRangeAbove: aboveHints,
  };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PRACTICE_LOW_KEY: PRACTICE_LOW_KEY,
    PRACTICE_HIGH_KEY: PRACTICE_HIGH_KEY,
    noteName: vmNoteName,
    isBlackKey: isBlackKey,
    roleGlyph: roleGlyph,
    buildKeyboardLayout: buildKeyboardLayout,
    buildDisplayOccurrences: buildDisplayOccurrences,
    buildPracticeView: buildPracticeView,
  };
}


/* ===== practice-ui.js ===== */
/*
 * YL 练琴 浮窗 UI（Max v8ui / mgraphics）
 * M1：瀑布 + 49 键实按层 + 循环预览 + 越界提示 + 最简控制/角色选择 + 诊断页。
 * 只负责绘制与点击命令；权威状态全部在主 patcher 的 PracticeEngine 中。
 */

mgraphics.init();
mgraphics.autofill = 0;
mgraphics.relative_coords = 0;

var snap = null;
var lastSnapAt = 0;
var hitRegions = [];
var diagOpen = false;
var chartTargets = null;   // 来自 ylchart 的可见目标清单（仅在谱面/角色变化时更新）
var chartGen = 0;
var lastChartRequestGen = -1;
var rolePage = 0;          // 轨道角色按钮分页（CR-10）

var C = {
  bg: [0.070, 0.078, 0.095, 1.0],
  bg2: [0.090, 0.101, 0.122, 1.0],
  panel: [0.108, 0.119, 0.143, 1.0],
  panelLine: [0.196, 0.216, 0.255, 1.0],
  control: [0.155, 0.170, 0.200, 1.0],
  controlOn: [0.130, 0.300, 0.450, 1.0],
  controlDisabled: [0.110, 0.118, 0.135, 1.0],
  text: [0.925, 0.940, 0.965, 1.0],
  muted: [0.565, 0.605, 0.665, 1.0],
  dim: [0.40, 0.44, 0.50, 1.0],
  accent: [0.290, 0.620, 1.000, 1.0],
  blue: [0.310, 0.620, 1.000, 1.0],
  orange: [1.000, 0.620, 0.220, 1.0],
  grayRole: [0.620, 0.655, 0.710, 1.0],
  green: [0.310, 0.820, 0.560, 1.0],
  red: [0.960, 0.400, 0.400, 1.0],
  chipOn: [0.120, 0.290, 0.210, 1.0],
  chipOff: [0.160, 0.170, 0.195, 1.0],
  warnBg: [0.230, 0.160, 0.090, 1.0],
  whiteKey: [0.910, 0.920, 0.945, 1.0],
  whiteKeyStroke: [0.28, 0.30, 0.34, 1.0],
  blackKey: [0.095, 0.105, 0.125, 1.0],
  blackKeyStroke: [0.26, 0.28, 0.33, 1.0],
  liveWhite: [0.240, 0.800, 0.720, 1.0],
  liveBlack: [0.130, 0.560, 0.520, 1.0],
  keyLabel: [0.30, 0.32, 0.36, 1.0],
  grid: [0.135, 0.150, 0.178, 0.55],
  gridOctave: [0.190, 0.215, 0.255, 0.75],
};

function ylsnap(json) {
  try {
    snap = JSON.parse(json);
  } catch (e) {
    snap = null;
  }
  if (snap && snap.chartGen !== undefined && snap.chartGen !== chartGen
      && lastChartRequestGen !== snap.chartGen) {
    lastChartRequestGen = snap.chartGen;
    cmdChart();
  }
  lastSnapAt = Date.now();
  mgraphics.redraw();
}

function ylchart(json) {
  try {
    var obj = JSON.parse(json);
    chartTargets = Array.isArray(obj.targets) ? obj.targets : [];
    chartGen = obj.gen || 0;
  } catch (e2) {
    chartTargets = null;
  }
  mgraphics.redraw();
}

function onresize() {
  mgraphics.redraw();
}

// ---------- 基础绘图 ----------

function useFont(size) {
  mgraphics.select_font_face("PingFang SC");
  mgraphics.set_font_size(size);
}

function textWidth(s, size) {
  useFont(size);
  return mgraphics.text_measure(s)[0];
}

function textAt(s, x, y, size, color) {
  useFont(size);
  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
  mgraphics.move_to(x, y);
  mgraphics.show_text(s);
}

function rightTextAt(s, rightX, y, size, color) {
  var w = textWidth(s, size);
  textAt(s, rightX - w, y, size, color);
}

function centerTextAt(s, cx, y, size, color) {
  var w = textWidth(s, size);
  textAt(s, cx - w / 2, y, size, color);
}

function fillRect(x, y, w, h, color) {
  if (w <= 0 || h <= 0) return;
  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
  mgraphics.rectangle(x, y, w, h);
  mgraphics.fill();
}

function strokeRect(x, y, w, h, color, lw) {
  if (w <= 0 || h <= 0) return;
  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
  mgraphics.set_line_width(lw || 1);
  mgraphics.rectangle(x, y, w, h);
  mgraphics.stroke();
}

function alphaColor(c, a) {
  return [c[0], c[1], c[2], a];
}

function roleColor(role) {
  if (role === 'left') return C.blue;
  if (role === 'right') return C.orange;
  if (role === 'unsplit') return C.grayRole;
  return C.panelLine;
}

function roleLabel(role) {
  if (role === 'left') return '左手谱';
  if (role === 'right') return '右手谱';
  if (role === 'unsplit') return '未分手谱';
  return '不参与';
}

function handLabel(mode) {
  if (mode === 'leftOnly') return '只练左手';
  if (mode === 'rightOnly') return '只练右手';
  return '双手';
}

// ---------- 与核心通信 ----------

function cmdSet(k, v) { outlet(0, 'cmd', 'set', k, v); }
function cmdRole(k, v) { outlet(0, 'cmd', 'role', k, v); }
function cmdPanic() { outlet(0, 'cmd', 'panic'); }
function cmdChart() { outlet(0, 'cmd', 'chart'); }

function addHit(x, y, w, h, action, a, b) {
  hitRegions.push({ x: x, y: y, w: w, h: h, action: action, a: a, b: b });
}

function drawButton(x, y, h, label, active, enabled, accent, action, a, b) {
  var w = Math.max(38, Math.ceil(textWidth(label, 13) + 22));
  var fill = !enabled ? C.controlDisabled : (active ? C.controlOn : C.control);
  fillRect(x, y, w, h, fill);
  strokeRect(x + 0.5, y + 0.5, w - 1, h - 1, (active && enabled) ? accent : C.panelLine, 1);
  centerTextAt(label, x + w / 2, y + h / 2 + 5, 13, enabled ? (active ? C.text : C.muted) : C.dim);
  if (enabled) addHit(x, y, w, h, action, a, b);
  return w;
}

function chip(label, rightX, y, on, onColor) {
  var tw = textWidth(label, 14);
  var padX = 12;
  var w = Math.max(86, tw + padX * 2);
  var x = rightX - w;
  fillRect(x, y - 20, w, 28, on ? C.chipOn : C.chipOff);
  strokeRect(x + 0.5, y - 19.5, w - 1, 27, on ? onColor : C.panelLine, 1);
  centerTextAt(label, x + w / 2, y, 14, on ? onColor : C.muted);
  return w;
}

// ---------- 各区域绘制 ----------

function drawHeader(W, H) {
  fillRect(0, 0, W, 70, C.panel);
  fillRect(0, 69, W, 1, C.panelLine);
  fillRect(20, 17, 4, 36, C.accent);
  textAt("YL 练琴", 38, 38, 24, C.text);
  var subtitle = '弹奏轨：' + (snap && snap.playingTrackName ? snap.playingTrackName : '—');
  textAt(subtitle, 38, 59, 13, C.muted);
  if (snap) {
    var right = W - 22;
    var w1 = chip(snap.playing ? '播放中' : '已停止', right, 32, !!snap.playing, C.green);
    right -= w1 + 8;
    var w2 = chip(snap.loop ? '循环 开' : '循环 关', right, 32, !!snap.loop, C.accent);
    right -= w2 + 14;
    var meta = '预览 ' + snap.previewBeats + ' 拍 · 目标 ' + (snap.visibleTargets || 0) + '/' + (snap.targets || 0);
    rightTextAt(meta, right, 29, 13, C.muted);
  } else {
    rightTextAt('等待 Live 数据…', W - 22, 36, 14, C.muted);
  }
}

function drawStatusBanner(W, y, snap) {
  if (!snap || !snap.statusCode || snap.statusCode === 'ok' || !snap.statusText) return false;
  var warn = snap.statusCode === 'playing_track_role' || snap.statusCode === 'track_issue'
    || snap.statusCode === 'snapshot_error' || snap.statusCode === 'snapshot_suspended';
  var bg = warn ? C.warnBg : C.chipOff;
  var fg = warn ? C.orange : C.text;
  fillRect(24, y, W - 48, 30, bg);
  strokeRect(24.5, y + 0.5, W - 49, 29, C.panelLine, 1);
  textAt(snap.statusText, 36, y + 20, 13, fg);
  return true;
}

function drawPractice(snap, x, y, w, h, showDiag) {
  var targets = [];
  // PERF-03：优先使用低频 ylchart 缓存；兼容旧快照中的 targetList 字段
  var list = (chartTargets !== null) ? chartTargets : (snap.targetList || []);
  for (var i = 0; i < list.length; i++) {
    var a = list[i];
    targets.push({ id: 't' + i, role: a[3], pitch: a[0], onsetBeat: a[1], endBeat: a[2], velocity: 80 });
  }
  var view = buildPracticeView({
    x: x, y: y, width: w, height: h,
    currentBeat: snap.beat,
    previewBeats: snap.previewBeats,
    targets: targets,
    loop: { enabled: snap.loop, start: snap.loopStart, end: snap.loopEnd },
    livePitches: snap.livePitches || [],
  });

  var wf = view.waterfall;
  var kb = view.keyboard;

  fillRect(x, y, w, wf.height, C.bg2);

  // 列辅助线：白键分界 + 每个八度 C 线更明显
  for (var wkIdx = 0; wkIdx < kb.whiteKeys.length; wkIdx++) {
    var wk0 = kb.whiteKeys[wkIdx];
    if (wk0.pitch % 12 === 0) {
      fillRect(wk0.x, y, 1, wf.height, C.gridOctave);
    } else {
      fillRect(wk0.x, y, 1, wf.height, C.grid);
    }
  }

  // 循环折返线
  for (var lm = 0; lm < view.loopMarkers.length; lm++) {
    var marker = view.loopMarkers[lm];
    fillRect(x, marker.y - 0.5, w, 1.5, alphaColor(C.accent, 0.72));
    rightTextAt('循环折返 → 下一轮', x + w - 8, marker.y - 5, 12, alphaColor(C.accent, 0.95));
  }

  // 音块
  for (var b = 0; b < view.blocks.length; b++) {
    var blk = view.blocks[b];
    var col = roleColor(blk.role);
    var alpha = blk.isPreviewCopy ? 0.52 : 0.92;
    fillRect(blk.x, blk.y, blk.w, blk.h, alphaColor(col, alpha));
    strokeRect(blk.x + 0.5, blk.y + 0.5, blk.w - 1, blk.h - 1, alphaColor([1, 1, 1, 1], blk.isPreviewCopy ? 0.25 : 0.38), 1);
    if (blk.glyph && blk.w >= 13 && blk.h >= 15) {
      centerTextAt(blk.glyph, blk.x + blk.w / 2, blk.y + Math.min(blk.h - 4, 15), 11, alphaColor([1, 1, 1, 1], blk.isPreviewCopy ? 0.7 : 0.96));
    }
  }

  // 判定线
  fillRect(x, view.judgementY - 1, w, 2, C.accent);

  // 键盘：白键填充 → 黑键填充 → 白键描边/标签 → 黑键描边
  var ki;
  for (ki = 0; ki < kb.whiteKeys.length; ki++) {
    var wkey = kb.whiteKeys[ki];
    fillRect(wkey.x, wkey.y, wkey.w, wkey.h, wkey.live ? C.liveWhite : C.whiteKey);
    strokeRect(wkey.x + 0.5, wkey.y + 0.5, wkey.w - 1, wkey.h - 1, C.whiteKeyStroke, 1);
  }
  for (ki = 0; ki < kb.blackKeys.length; ki++) {
    var bkey = kb.blackKeys[ki];
    fillRect(bkey.x, bkey.y, bkey.w, bkey.h, bkey.live ? C.liveBlack : C.blackKey);
    strokeRect(bkey.x + 0.5, bkey.y + 0.5, bkey.w - 1, bkey.h - 1, C.blackKeyStroke, 1);
  }
  // 目标键描边（对应角色色）；实按填充已是另一种颜色，两者共存
  for (ki = 0; ki < kb.whiteKeys.length; ki++) {
    var wk1 = kb.whiteKeys[ki];
    if (wk1.targetRoles && wk1.targetRoles.length) {
      strokeRect(wk1.x + 2, wk1.y + 2, wk1.w - 4, wk1.h - 4, roleColor(wk1.targetRoles[0]), 3);
    }
    if (wk1.pitch % 12 === 0) {
      centerTextAt(wk1.name, wk1.x + wk1.w / 2, wk1.y + wk1.h - 8, 11, C.keyLabel);
    }
  }
  for (ki = 0; ki < kb.blackKeys.length; ki++) {
    var bk1 = kb.blackKeys[ki];
    if (bk1.targetRoles && bk1.targetRoles.length) {
      strokeRect(bk1.x + 1.5, bk1.y + 1.5, bk1.w - 3, bk1.h - 3, roleColor(bk1.targetRoles[0]), 3);
    }
  }

  // 越界提示
  if (view.outOfRangeBelow.length) {
    var belowNames = [];
    for (var d = 0; d < view.outOfRangeBelow.length; d++) belowNames.push(view.outOfRangeBelow[d].name);
    textAt('↓ 低于 C2：' + belowNames.join(' '), x + 10, view.judgementY - 10, 13, C.orange);
  }
  if (view.outOfRangeAbove.length) {
    var aboveNames = [];
    for (var u = 0; u < view.outOfRangeAbove.length; u++) aboveNames.push(view.outOfRangeAbove[u].name);
    rightTextAt(aboveNames.join(' ') + ' 高于 C6 ↑', x + w - 10, view.judgementY - 10, 13, C.orange);
  }

  if (showDiag) drawDiagnosticsOverlay(snap, x, y, w, h);
}

function drawControls(snap, x, y, w, h) {
  fillRect(x, y, w, h, C.panel);
  strokeRect(x + 0.5, y + 0.5, w - 1, h - 1, C.panelLine, 1);
  if (!snap) {
    textAt('等待 Live 数据…', x + 14, y + 28, 14, C.muted);
    return;
  }
  // 第一行：常用开关 + 预览 + 诊断 + panic
  var rowY = y + 10;
  var bh = 32;
  var cx = x + 12;
  var gap = 7;

  // 示范
  var demoLabel = '示范 ' + (snap.demoOn ? '开' : '关');
  cx += drawButton(cx, rowY, bh, demoLabel, !!snap.demoOn, true, C.accent, 'set', 'demoOn', snap.demoOn ? 0 : 1) + gap;

  // 手部模式
  var handLabels = { both: '双手', leftOnly: '只练左手', rightOnly: '只练右手' };
  cx += drawButton(cx, rowY, bh, '手部 ' + (handLabels[snap.handMode] || '双手'), snap.handMode !== 'both', true, C.accent, 'cycleHand') + gap;

  // 伴弹（仅单手模式可用）
  var accEnabled = snap.handMode !== 'both';
  var accLabel = '伴弹 ' + (accEnabled ? (snap.accompanyOn ? '开' : '关') : '—');
  cx += drawButton(cx, rowY, bh, accLabel, accEnabled && !!snap.accompanyOn, accEnabled, C.accent, 'set', 'accompanyOn', snap.accompanyOn ? 0 : 1) + gap;

  // 反馈
  var fbLabel = '反馈 ' + (snap.feedbackOn ? '开' : '关');
  cx += drawButton(cx, rowY, bh, fbLabel, !!snap.feedbackOn, true, C.accent, 'set', 'feedbackOn', snap.feedbackOn ? 0 : 1) + gap;

  // 预览拍数
  textAt('预览', cx + 2, rowY + 21, 13, C.muted);
  cx += Math.ceil(textWidth('预览', 13)) + 8;
  var previews = [4, 8, 16];
  for (var p = 0; p < previews.length; p++) {
    var pv = previews[p];
    cx += drawButton(cx, rowY, bh, String(pv), snap.previewBeats === pv, true, C.accent, 'preview', pv) + 5;
  }
  cx += 4;

  // 诊断
  cx += drawButton(cx, rowY, bh, '诊断', diagOpen, true, C.accent, 'diag') + gap;

  // panic 右对齐
  var panicLabel = '停止示范并清亮键';
  var pw = Math.min(Math.max(150, Math.ceil(textWidth(panicLabel, 13) + 24)), Math.max(60, x + w - cx - 10));
  var px = x + w - pw - 12;
  if (px < cx) px = cx;
  fillRect(px, rowY, pw, bh, [0.38, 0.16, 0.16, 1]);
  strokeRect(px + 0.5, rowY + 0.5, pw - 1, bh - 1, alphaColor(C.red, 0.8), 1);
  centerTextAt(panicLabel, px + pw / 2, rowY + 21, 13, C.text);
  addHit(px, rowY, pw, bh, 'panic');

  // 第二行：谱面角色
  var row2Y = y + 56;
  textAt('谱面角色', x + 14, row2Y + 21, 13, C.muted);
  var rx = x + 14 + Math.ceil(textWidth('谱面角色', 13)) + 12;
  var tracks = snap.tracks || [];
  if (!tracks.length) {
    textAt('未发现轨道', rx, row2Y + 21, 13, C.dim);
    return;
  }
  var rightLimit = x + w - 12;
  var pagerReserve = 86;
  var avail = rightLimit - rx - pagerReserve;
  if (avail < 96) avail = Math.max(60, rightLimit - rx - pagerReserve);
  // 构建分页：长名称截断到单页可用宽度；每页至少放 1 条轨道，确保全部轨道可访问
  var pages = [];
  var curPage = [];
  var used = 0;
  for (var ti = 0; ti < tracks.length; ti++) {
    var tr = tracks[ti];
    var isPlaying = !!tr.isPlayingTrack;
    var rawLabel = (tr.name || ('轨道 ' + (ti + 1))) + '：' + (isPlaying ? '弹奏轨（不可作谱面）' : roleLabel(tr.role));
    var label = fitText(rawLabel, Math.max(24, avail - 22), 13);
    var bw = Math.min(avail, Math.ceil(textWidth(label, 13)) + 22);
    if (bw < 48) bw = Math.min(Math.max(48, avail), 48);
    if (curPage.length > 0 && used + bw + 7 > avail) {
      pages.push(curPage);
      curPage = [];
      used = 0;
    }
    curPage.push({ track: tr, label: label, width: bw, isPlaying: isPlaying });
    used += bw + 7;
  }
  if (curPage.length) pages.push(curPage);
  if (rolePage < 0) rolePage = 0;
  if (rolePage >= pages.length) rolePage = pages.length - 1;
  var page = pages[rolePage];
  for (var pi = 0; pi < page.length; pi++) {
    var item = page[pi];
    var ptr = item.track;
    var isPlay = item.isPlaying;
    var rcol = isPlay ? C.panelLine : roleColor(ptr.role);
    var rfill = isPlay ? C.controlDisabled : ((ptr.role && ptr.role !== 'none') ? C.controlOn : C.control);
    fillRect(rx, row2Y, item.width, 32, rfill);
    strokeRect(rx + 0.5, row2Y + 0.5, item.width - 1, 31, rcol, rcol === C.panelLine ? 1 : 1.5);
    centerTextAt(item.label, rx + item.width / 2, row2Y + 21, 13, isPlay ? C.dim : C.text);
    if (!isPlay) addHit(rx, row2Y, item.width, 32, 'roleCycle', ptr.key);
    rx += item.width + 7;
  }
  if (pages.length > 1) {
    var pagerX = rightLimit - 78;
    var prevEnabled = rolePage > 0;
    var nextEnabled = rolePage < pages.length - 1;
    drawPagerButton(pagerX, row2Y, '‹', prevEnabled, 'rolePrev');
    centerTextAt((rolePage + 1) + '/' + pages.length, pagerX + 39, row2Y + 21, 12, C.muted);
    drawPagerButton(pagerX + 52, row2Y, '›', nextEnabled, 'roleNext');
  }
}

function fitText(s, maxW, size) {
  s = String(s);
  if (maxW <= 8 || textWidth(s, size) <= maxW) return s;
  var t = s;
  while (t.length > 1 && textWidth(t + '…', size) > maxW) t = t.slice(0, -1);
  return t + '…';
}

function drawPagerButton(x, y, glyph, enabled, action) {
  fillRect(x, y, 26, 32, enabled ? C.control : C.controlDisabled);
  strokeRect(x + 0.5, y + 0.5, 25, 31, C.panelLine, 1);
  centerTextAt(glyph, x + 13, y + 22, 16, enabled ? C.text : C.dim);
  if (enabled) addHit(x, y, 26, 32, action);
}

function drawDiagnosticsOverlay(snap, ax, ay, aw, ah) {
  var w = Math.min(360, aw - 24);
  var x = ax + aw - w - 12;
  var y = ay + 12;
  var lines = [
    '拍位 ' + snap.beat.toFixed(3) + ' 拍 · ' + snap.bpm.toFixed(2) + ' BPM',
    '播放 ' + (snap.playing ? '中' : '停') + ' · 循环 ' + (snap.loop ? '[' + snap.loopStart.toFixed(2) + ',' + snap.loopEnd.toFixed(2) + ')' : '关'),
    '目标 可见 ' + snap.visibleTargets + ' / 总 ' + snap.targets + ' · 示范活动 ' + snap.demoActive,
    'tick 均 ' + snap.tickAvg.toFixed(2) + ' ms（' + snap.tickMin.toFixed(2) + '–' + snap.tickMax.toFixed(2) + '）',
    'LOM 拍位更新 ' + snap.songUpdates + ' 次/2s · 均 ' + snap.songAvg.toFixed(1) + ' ms',
    '上次判定 ' + snap.lastKind + (snap.lastDeltaMs !== null ? ' · ' + snap.lastDeltaMs + ' ms' : ''),
    '实按 ' + snap.liveText,
    '校准 ' + snap.calibrationMs + ' ms · 命中 ±' + snap.hitMs + ' · 早晚 ±' + snap.earlyLateMs,
    'LOM 快照 ' + snap.snapshotLastMs + ' ms/次 · 第 ' + snap.snapshotCount + ' 次',
    '状态 ' + snap.statusCode + (snap.error ? ' · 错误 ' + snap.error : ''),
  ];
  var h = lines.length * 20 + 40;
  fillRect(x, y, w, h, [0.06, 0.07, 0.085, 0.94]);
  strokeRect(x + 0.5, y + 0.5, w - 1, h - 1, C.panelLine, 1);
  textAt('诊断', x + 12, y + 22, 14, C.accent);
  for (var i = 0; i < lines.length; i++) {
    textAt(lines[i], x + 12, y + 44 + i * 20, 12, i === 9 && snap.statusCode !== 'ok' ? C.orange : C.muted);
  }
}

function paint() {
  hitRegions = [];
  var size = mgraphics.size;
  var W = size[0];
  var H = size[1];
  if (!(W > 0 && H > 0)) return;

  fillRect(0, 0, W, H, C.bg);
  drawHeader(W, H);

  var top = 80;
  if (snap && drawStatusBanner(W, top, snap)) top += 38;

  var ctrlH = 100;
  var ctrlY = H - ctrlH - 12;
  var practiceX = 24;
  var practiceY = top + 4;
  var practiceW = W - 48;
  var practiceH = Math.max(140, ctrlY - 8 - practiceY);

  if (!snap) {
    textAt('等待 Live 数据…（若一直空白，查看 Max 控制台）', 28, practiceY + 40, 16, C.muted);
  } else {
    drawPractice(snap, practiceX, practiceY, practiceW, practiceH, diagOpen);
  }
  drawControls(snap, 24, ctrlY, Math.max(100, W - 48), ctrlH);

  if (snap && snap.error) {
    rightTextAt('错误：' + snap.error, W - 24, H - 2, 11, C.red);
  }
}

// ---------- 鼠标 ----------

function onclick(x, y, but, cmd, shift, capslock, option, ctrl) {
  if (but === 2) return; // 忽略右键
  if (!snap) return;
  for (var i = hitRegions.length - 1; i >= 0; i--) {
    var r = hitRegions[i];
    if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
      handleAction(r);
      return;
    }
  }
}

function handleAction(r) {
  if (r.action === 'set') {
    cmdSet(r.a, r.b);
  } else if (r.action === 'cycleHand') {
    var mode = snap.handMode || 'both';
    var next = mode === 'both' ? 'leftOnly' : (mode === 'leftOnly' ? 'rightOnly' : 'both');
    cmdSet('handMode', next);
  } else if (r.action === 'preview') {
    cmdSet('previewBeats', r.a);
  } else if (r.action === 'roleCycle') {
    var role = 'none';
    var tracks = snap.tracks || [];
    for (var i = 0; i < tracks.length; i++) if (tracks[i].key === r.a) role = tracks[i].role || 'none';
    var order = ['none', 'left', 'right', 'unsplit'];
    var idx = order.indexOf(role);
    var nextRole = order[(idx + 1) % order.length];
    cmdRole(r.a, nextRole);
  } else if (r.action === 'rolePrev') {
    if (rolePage > 0) rolePage--;
    mgraphics.redraw();
  } else if (r.action === 'roleNext') {
    rolePage++;
    mgraphics.redraw();
  } else if (r.action === 'diag') {
    diagOpen = !diagOpen;
    mgraphics.redraw();
  } else if (r.action === 'panic') {
    cmdPanic();
  }
}
