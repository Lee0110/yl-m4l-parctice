/* ===== view-model.js (UI 侧共用纯函数) ===== */
'use strict';

/*
 * 练琴窗纯视图模型（PRD2 M2）。
 * 不依赖 Max / mgraphics / Date；输入均为普通对象，输出可直接绘制的坐标与标签。
 * v8ui 只负责读取本模型并绘制、发送命令。
 *
 * 坐标约定（mgraphics 同向）：原点左上，x 向右，y 向下。
 * 瀑布区（演奏区去掉键盘）：顶部到判定线为未来区，判定线到键盘上沿为经过区。
 * 判定线位于瀑布自上而下 80% 处；纵向拍位以四分音符拍为单位，拍位越大越靠上。
 * 音块下沿对应起音、上沿对应结束；音头越过判定线后，线下部分变暗，线上剩余部分继续缩短。
 */

var VM_KEYBOARD_RANGES = {
  49: { keyboardSize: 49, lowKey: 36, highKey: 84 },  // C2–C6
  61: { keyboardSize: 61, lowKey: 36, highKey: 96 },  // C2–C7
  88: { keyboardSize: 88, lowKey: 21, highKey: 108 }, // A0–C8
};

function vmKeyboardRange(size) {
  return VM_KEYBOARD_RANGES[size === 61 || size === 88 ? size : 49];
}
var VM_TOP_BAR_HEIGHT = 48;
var VM_KEYBOARD_RATIO = 0.14;
function vmKeyboardHeight(height) {
  return Math.max(1, Math.round(height * VM_KEYBOARD_RATIO));
}
var VM_JUDGEMENT_RATIO = 0.8;
var VM_SYMBOL_CLEAR_MS = 620;
var VM_SYMBOL_FADE_MS = 320;
var VM_SYMBOL_TOTAL_MS = 940;
var VM_RING_MS = 340;
var VM_FLASH_MS = 160;
var VM_TRAIL_MS = 520;
var VM_MAX_EXTRAPOLATE_MS = 400;
var VM_MATCH_BEAT_TOL = 1e-4; // sustain/trail 与 occurrence 起止拍匹配容差（核心快照拍位保留 5 位小数）
var VM_ROLE_ORDER = ['left', 'right', 'unsplit'];
// 模块私有 token：只有 uiNormOccurrence 规范化后的对象才带这个引用（JSON 无法伪造）。
var VM_READY_TOKEN = {};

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

function vmNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function vmClamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function vmTruthy(v) {
  return v === true || v === 1 || v === '1';
}

function vmRole(role) {
  if (role === 'left' || role === 'right' || role === 'unsplit') return role;
  return 'unsplit';
}

/*
 * 键盘几何（纯静态，不含按键状态），缺省沿用 49 键。
 * 白键等宽；黑键中心落在相邻白键交界的白键边界上，长度为白键的 62%。
 * 返回 { whiteKeys, blackKeys, keysByPitch, totalWhites, totalBlacks, unit, ... }
 */
function buildKeyboardLayout(x, y, width, height, keyboardSize) {
  var range = vmKeyboardRange(keyboardSize);
  var low = range.lowKey;
  var high = range.highKey;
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
        x: x + whiteIndexBefore * unit, y: y, w: unit, h: height,
        whiteIndex: whiteIndexBefore,
        centerX: x + (whiteIndexBefore + 0.5) * unit,
        centerY: y + height / 2,
      };
      whiteKeys.push(wk);
      keysByPitch[pp] = wk;
      whiteIndexBefore++;
    } else {
      var bk = {
        pitch: pp, name: vmNoteName(pp), black: true,
        x: x + whiteIndexBefore * unit - blackW / 2, y: y, w: blackW, h: blackH,
        whiteIndex: whiteIndexBefore,
        centerX: x + whiteIndexBefore * unit,
        centerY: y + blackH / 2,
      };
      blackKeys.push(bk);
      keysByPitch[pp] = bk;
    }
  }
  return {
    x: x, y: y, width: width, height: height,
    keyboardSize: range.keyboardSize, lowKey: low, highKey: high,
    unit: unit, whiteKeys: whiteKeys, blackKeys: blackKeys, keysByPitch: keysByPitch,
    totalWhites: whiteKeys.length, totalBlacks: blackKeys.length,
  };
}

var _vmKeyboardCache = { key: '', layout: null };

function vmCachedKeyboard(x, y, width, height, keyboardSize) {
  var size = vmKeyboardRange(keyboardSize).keyboardSize;
  var key = x + ',' + y + ',' + width + ',' + height + ',' + size;
  if (_vmKeyboardCache.key !== key || !_vmKeyboardCache.layout) {
    _vmKeyboardCache.key = key;
    _vmKeyboardCache.layout = buildKeyboardLayout(x, y, width, height, size);
  }
  return _vmKeyboardCache.layout;
}

function vmClearCaches() {
  _vmKeyboardCache.key = '';
  _vmKeyboardCache.layout = null;
}

function vmNormalizeOccurrence(raw, index) {
  if (!raw) return null;
  // UI（uiNormOccurrence）与视图共用同一规范化口径：带私有 token 的对象直接复用，避免逐帧重建。
  if (!Array.isArray(raw) && typeof raw === 'object' && raw._vmReady === VM_READY_TOKEN) return raw;
  var id, visualId, pitch, onsetBeat, endBeat, role, velocity, isPreviewCopy, roundIndex;
  var baseOnsetBeat = NaN, baseEndBeat = NaN;
  if (Array.isArray(raw)) {
    id = raw[0] !== undefined ? String(raw[0]) : 'o' + index;
    visualId = raw[1] !== undefined ? String(raw[1]) : id;
    pitch = vmNum(raw[2], NaN);
    onsetBeat = vmNum(raw[3], NaN);
    endBeat = vmNum(raw[4], NaN);
    role = vmRole(raw[5]);
    velocity = vmNum(raw[6], 80);
    isPreviewCopy = vmTruthy(raw[7]);
    roundIndex = vmNum(raw[8], 0);
    baseOnsetBeat = vmNum(raw[9], NaN);
    baseEndBeat = vmNum(raw[10], NaN);
  } else {
    id = raw.id !== undefined ? String(raw.id) : (raw.visualId !== undefined ? String(raw.visualId) : 'o' + index);
    visualId = raw.visualId !== undefined ? String(raw.visualId) : id;
    pitch = vmNum(raw.pitch, NaN);
    onsetBeat = vmNum(raw.onsetBeat !== undefined ? raw.onsetBeat : raw.onset, NaN);
    endBeat = vmNum(raw.endBeat !== undefined ? raw.endBeat : raw.end, NaN);
    role = vmRole(raw.role);
    velocity = vmNum(raw.velocity, 80);
    isPreviewCopy = vmTruthy(raw.isPreviewCopy);
    roundIndex = vmNum(raw.roundIndex, 0);
    baseOnsetBeat = vmNum(raw.baseOnsetBeat !== undefined ? raw.baseOnsetBeat : raw.baseOnset, NaN);
    baseEndBeat = vmNum(raw.baseEndBeat !== undefined ? raw.baseEndBeat : raw.baseEnd, NaN);
  }
  if (!isFinite(pitch) || !isFinite(onsetBeat) || !isFinite(endBeat)) return null;
  if (pitch < 0 || pitch > 127) return null;
  if (!(endBeat > onsetBeat + 1e-9)) return null;
  return {
    id: id, visualId: visualId, pitch: pitch, onsetBeat: onsetBeat, endBeat: endBeat,
    role: role, velocity: velocity, isPreviewCopy: isPreviewCopy, roundIndex: roundIndex,
    baseOnsetBeat: baseOnsetBeat, baseEndBeat: baseEndBeat,
  };
}

function vmNormalizeSustains(list) {
  var out = [];
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length; i++) {
    var s = list[i];
    if (!s || typeof s !== 'object') continue;
    var pitch = vmNum(s.pitch, NaN);
    var onsetBeat = vmNum(s.onsetBeat, NaN);
    var endBeat = vmNum(s.endBeat, NaN);
    if (!isFinite(pitch) || !isFinite(onsetBeat) || !isFinite(endBeat)) continue;
    if (pitch < 0 || pitch > 127) continue;
    var targetId = s.targetId !== undefined && s.targetId !== null ? String(s.targetId) : '';
    var key = s.key !== undefined && s.key !== null ? String(s.key) : (targetId + ':' + onsetBeat + ':' + endBeat + ':' + pitch);
    out.push({
      key: key, targetId: targetId, pitch: pitch, role: vmRole(s.role),
      onsetBeat: onsetBeat, endBeat: endBeat, endedAt: vmNum(s.endedAt, NaN),
    });
  }
  return out;
}

function vmNormalizeTrails(list) {
  var out = [];
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length; i++) {
    var tr = list[i];
    if (!tr || typeof tr !== 'object') continue;
    var pitch = vmNum(tr.pitch, NaN);
    var onsetBeat = vmNum(tr.onsetBeat, NaN);
    var endBeat = vmNum(tr.endBeat, NaN);
    var endedAt = vmNum(tr.endedAt, NaN);
    if (!isFinite(pitch) || !isFinite(onsetBeat) || !isFinite(endBeat) || !isFinite(endedAt)) continue;
    var targetId = tr.targetId !== undefined && tr.targetId !== null ? String(tr.targetId) : '';
    var key = tr.key !== undefined && tr.key !== null ? String(tr.key) : (targetId + ':' + onsetBeat + ':' + endBeat + ':' + pitch);
    out.push({
      key: key, targetId: targetId, pitch: pitch, role: vmRole(tr.role),
      onsetBeat: onsetBeat, endBeat: endBeat, endedAt: endedAt,
    });
  }
  return out;
}

function vmSameTarget(rec, block) {
  if (!rec || !block) return false;
  if (rec.pitch !== block.pitch) return false;
  // 只放宽起止拍匹配：occurrence 来自 ylwin（round 5 位），sustain/trail 可能带未取整的三连音拍位。
  if (Math.abs(rec.onsetBeat - block.onsetBeat) > VM_MATCH_BEAT_TOL) return false;
  if (Math.abs(rec.endBeat - block.endBeat) > VM_MATCH_BEAT_TOL) return false;
  if (rec.targetId && rec.targetId !== block.id && rec.targetId !== block.visualId) return false;
  return true;
}

// UI 窗口在下一条 ylwin 前保持不变，连奏关系只需计算一次。
// 模块调用者仍可逐帧传入可变数组，此时从本次规范化结果重新计算。
function vmPrepareWindow(occurrences) {
  // 同音连奏：若一个出现结束于另一个同音出现的起音，渲染时在边界各收 1px 留可见间隙。
  // 同音连奏边界索引：按 1e-6 量化为桶，查询时检查相邻 3 个桶并做精确 |a-b|<=1e-6 比较，
  // 与旧实现的逐项扫描判定完全等价（跨半格边界也不会漏判），同时避免 O(k²) 扫描。
  var onsetBuckets = {};
  var endBuckets = {};
  function addBucket(map, key, beat) {
    var arr = map[key];
    if (!arr) { arr = []; map[key] = arr; }
    arr.push(beat);
  }
  function hasWithin(map, pitch, beat) {
    var k = Math.round(beat * 1e6);
    for (var d = -1; d <= 1; d++) {
      var arr = map[pitch + '|' + (k + d)];
      if (!arr) continue;
      for (var ai = 0; ai < arr.length; ai++) {
        if (Math.abs(arr[ai] - beat) <= 1e-6) return true;
      }
    }
    return false;
  }
  for (var ti = 0; ti < occurrences.length; ti++) {
    var to = occurrences[ti];
    addBucket(onsetBuckets, to.pitch + '|' + Math.round(to.onsetBeat * 1e6), to.onsetBeat);
    addBucket(endBuckets, to.pitch + '|' + Math.round(to.endBeat * 1e6), to.endBeat);
  }
  var gaps = [];
  for (var i = 0; i < occurrences.length; i++) {
    var occ = occurrences[i];
    gaps.push((hasWithin(onsetBuckets, occ.pitch, occ.endBeat) ? 1 : 0)
      | (hasWithin(endBuckets, occ.pitch, occ.onsetBeat) ? 2 : 0));
  }
  return { token: VM_READY_TOKEN, occurrences: occurrences, gaps: gaps };
}

/*
 * 构建演奏区视图（瀑布 + 经过区 + 键盘 + 网格 + 循环标记 + 持续重合/余光 + 越界提示）。
 *
 * input: {
 *   x, y, width, height,          // 演奏区外框（顶栏以下）
 *   keyboardSize,                 // 可选 49、61 或 88，只影响显示音域
 *   currentBeat, previewBeats,    // 视觉拍位（可插值）、预览拍数
 *   beatsPerBar,                  // 可选，默认 4；仅用于小节线/小节号
 *   occurrences,                  // ylwin 的可见目标（对象或数组形式）
 *   loopActive, loopMarkers,      // ylwin 的循环信息
 *   livePitches,                  // 现场实按键（真实按下，不含示范）
 *   sustains,                     // 当前持续重合 [{key,targetId,pitch,role,onsetBeat,endBeat}]
 *   trails,                       // 余光 [{key,targetId,pitch,role,onsetBeat,endBeat,endedAt}]
 *   nowMs,                        // 评估余光年龄用
 *   displayMode,                  // 'hands' | 'notes'
 *   feedbackOn                    // 可选；false 时忽略 sustains/trails
 * }
 */
function buildPracticeView(input) {
  input = input || {};
  var x = vmNum(input.x, 0);
  var y = vmNum(input.y, 0);
  var width = Math.max(1, vmNum(input.width, 1));
  var height = Math.max(1, vmNum(input.height, 1));
  var currentBeat = vmNum(input.currentBeat, 0);
  var previewBeats = vmNum(input.previewBeats, 8);
  if (!(previewBeats > 0)) previewBeats = 8;
  var beatsPerBar = Math.round(vmNum(input.beatsPerBar, 4));
  if (!(beatsPerBar >= 1 && beatsPerBar <= 32)) beatsPerBar = 4;
  var displayMode = input.displayMode === 'notes' ? 'notes' : 'hands';
  var feedbackOn = input.feedbackOn !== false;
  var nowMs = vmNum(input.nowMs, 0);

  var keyboardHeight = vmKeyboardHeight(height);
  var keyboardY = y + height - keyboardHeight;
  var waterfallTop = y;
  var waterfallHeight = Math.max(1, keyboardY - waterfallTop);
  var judgementY = waterfallTop + waterfallHeight * VM_JUDGEMENT_RATIO;
  var passedHeight = keyboardY - judgementY;
  var ppb = (judgementY - waterfallTop) / previewBeats; // 每拍像素（判定线上方高度 / 预览拍数）
  if (!(ppb > 0)) ppb = 1;
  var passedBeats = passedHeight / ppb;

  var keyboard = vmCachedKeyboard(x, keyboardY, width, keyboardHeight, input.keyboardSize);

  var liveSet = {};
  var livePitches = [];
  var rawLive = Array.isArray(input.livePitches) ? input.livePitches : [];
  for (var li = 0; li < rawLive.length; li++) {
    var lp = vmNum(rawLive[li], NaN);
    if (!isFinite(lp)) continue;
    lp = Math.round(lp);
    if (!keyboard.keysByPitch[lp]) continue;
    if (!liveSet[lp]) { liveSet[lp] = true; livePitches.push(lp); }
  }

  // ---- 目标键框：当前与预览内要用到的键（过去音不留框），左右角色有序 ----
  var rawOcc = Array.isArray(input.occurrences) ? input.occurrences : [];
  var prepared = input.preparedWindow;
  var occurrences = rawOcc;
  if (!prepared || prepared.token !== VM_READY_TOKEN || prepared.occurrences !== rawOcc) {
    occurrences = [];
    for (var oi = 0; oi < rawOcc.length; oi++) {
      var no = vmNormalizeOccurrence(rawOcc[oi], oi);
      if (no) occurrences.push(no);
    }
    prepared = vmPrepareWindow(occurrences);
  }
  var targetRoles = {};
  var roleFlags = {};
  for (var ti = 0; ti < occurrences.length; ti++) {
    var to = occurrences[ti];
    if (!(to.endBeat > currentBeat + 1e-9)) continue;                       // 已结束的过去音不留框
    if (!(to.onsetBeat < currentBeat + previewBeats - 1e-9)) continue;      // 预览窗口之外
    if (!keyboard.keysByPitch[to.pitch]) continue;
    var rf = roleFlags[to.pitch];
    if (!rf) { rf = {}; roleFlags[to.pitch] = rf; }
    rf[to.role] = true;
  }
  for (var pitchKey in roleFlags) {
    if (!Object.prototype.hasOwnProperty.call(roleFlags, pitchKey)) continue;
    var arr = [];
    for (var ri = 0; ri < VM_ROLE_ORDER.length; ri++) {
      if (roleFlags[pitchKey][VM_ROLE_ORDER[ri]]) arr.push(VM_ROLE_ORDER[ri]);
    }
    if (arr.length) targetRoles[pitchKey] = arr;
  }

  // ---- 音块与经过区 ----
  var blocks = [];
  var hintBelow = {};
  var hintAbove = {};
  for (var bi = 0; bi < occurrences.length; bi++) {
    var occ = occurrences[bi];
    var yEnd = judgementY - (occ.endBeat - currentBeat) * ppb;      // 上沿（结束）
    var yOnset = judgementY - (occ.onsetBeat - currentBeat) * ppb;  // 下沿（起音）
    // 同音连奏相邻边界（前一个 end == 后一个 onset）各收 1px，形成可见间隙。
    var gapTop = prepared.gaps[bi] & 1;
    var gapBottom = (prepared.gaps[bi] >> 1) & 1;
    if (gapTop || gapBottom) {
      var adjEnd = yEnd + gapTop;
      var adjOnset = yOnset - gapBottom;
      if (adjOnset - adjEnd > 1) { yEnd = adjEnd; yOnset = adjOnset; }
    }
    var key = keyboard.keysByPitch[occ.pitch];
    var visibleTop = Math.max(yEnd, waterfallTop);
    var visibleBottom = Math.min(yOnset, keyboardY);
    if (!key) {
      // 越界音：只在可见时间窗内给出两端的最近音名和额外数量
      if (yEnd >= keyboardY || yOnset <= waterfallTop) continue;
      var bucket = occ.pitch < keyboard.lowKey ? hintBelow : hintAbove;
      bucket[occ.pitch] = true;
      continue;
    }
    if (visibleBottom - visibleTop <= 0.25) continue;

    var futureTop = Math.max(yEnd, waterfallTop);
    var futureBottom = Math.min(yOnset, judgementY);
    var futureH = futureBottom - futureTop;
    if (!(futureH > 0.25)) futureH = 0;
    var passedTop = Math.max(yEnd, judgementY);
    var passedBottom = Math.min(yOnset, keyboardY);
    var passedH = passedBottom - passedTop;
    if (!(passedH > 0.25)) passedH = 0;

    var wKey = key.black ? key.w * 0.9 : keyboard.unit * 0.9;
    if (!(wKey > 1)) wKey = 1;
    var centerX = key.centerX;
    var blockX = centerX - wKey / 2;
    var glyph = roleGlyph(occ.role);
    var sideTick = occ.role === 'left' ? 'left' : (occ.role === 'right' ? 'right' : '');
    var label = '';
    var labelVisible = false;
    var labelY = 0;
    if (!(futureH === 0)) {
      label = displayMode === 'notes' ? vmNoteName(occ.pitch) : glyph;
      if (label !== '' && futureH >= 11 && wKey >= label.length * 5.6 + 3) {
        labelVisible = true;
        labelY = Math.min(futureBottom - 2.5, futureTop + 11.5);
      }
    }
    blocks.push({
      id: occ.id, visualId: occ.visualId, pitch: occ.pitch, role: occ.role,
      velocity: occ.velocity, onsetBeat: occ.onsetBeat, endBeat: occ.endBeat,
      isPreviewCopy: occ.isPreviewCopy, roundIndex: occ.roundIndex,
      x: blockX, y: visibleTop, w: wKey, h: visibleBottom - visibleTop,
      futureY: futureH > 0 ? futureTop : judgementY, futureH: futureH,
      passedY: passedH > 0 ? passedTop : keyboardY, passedH: passedH,
      futureTop: futureTop, futureBottom: futureBottom,
      clippedTop: yEnd < waterfallTop - 0.01,
      clippedBottom: yOnset > keyboardY + 0.01,
      passedOnly: futureH === 0,
      reachedLine: occ.onsetBeat <= currentBeat + 1e-9,
      compact: visibleBottom - visibleTop < 5,
      glyph: glyph, sideTick: sideTick, label: label, labelVisible: labelVisible, labelY: labelY,
      labelX: centerX,
      keyBlack: key.black, centerX: centerX, keyCenterX: key.centerX,
      sustain: false, sustainKey: '', trailAlpha: 0, trailKey: '',
    });
  }

  // ---- 持续重合（当前按住且目标正在过线）与余光（只跟随该次目标，不串同音） ----
  var sustainBeams = [];
  var trailBeams = [];
  if (feedbackOn) {
    var sustains = vmNormalizeSustains(input.sustains);
    for (var si = 0; si < sustains.length; si++) {
      var sus = sustains[si];
      var skey = keyboard.keysByPitch[sus.pitch];
      if (!skey) continue;
      sustainBeams.push({
        key: sus.key, targetId: sus.targetId, pitch: sus.pitch, role: sus.role,
        x: skey.centerX, top: judgementY, bottom: keyboardY,
        width: Math.max(2, Math.min(4, keyboard.unit * 0.12)),
      });
      for (var sb = 0; sb < blocks.length; sb++) {
        if (vmSameTarget(sus, blocks[sb])) {
          blocks[sb].sustain = true;
          blocks[sb].sustainKey = sus.key;
        }
      }
    }
    var rawTrails = vmNormalizeTrails(input.trails);
    for (var tj = 0; tj < rawTrails.length; tj++) {
      var trl = rawTrails[tj];
      var age = nowMs - trl.endedAt;
      if (!isFinite(age) || age < 0) age = 0;
      if (age >= VM_TRAIL_MS) continue;
      var alpha = 1 - age / VM_TRAIL_MS;
      if (!(alpha > 0)) continue;
      var tkey = keyboard.keysByPitch[trl.pitch];
      if (!tkey) continue;
      trailBeams.push({
        key: trl.key, targetId: trl.targetId, pitch: trl.pitch, role: trl.role,
        x: tkey.centerX, top: judgementY, bottom: keyboardY,
        width: Math.max(2, Math.min(4, keyboard.unit * 0.12)),
        age: age, alpha: alpha,
      });
      for (var tb = 0; tb < blocks.length; tb++) {
        var blk = blocks[tb];
        if (blk.sustain) continue;
        if (!vmSameTarget(trl, blk)) continue;
        if (alpha > blk.trailAlpha) {
          blk.trailAlpha = alpha;
          blk.trailKey = trl.key;
        }
      }
    }
  }

  // ---- 网格：可信拍线（整数拍）；小节线每 beatsPerBar 拍 ----
  var beats = [];
  var barLabels = [];
  var firstBeat = Math.ceil((currentBeat - passedBeats) - 1e-9);
  var lastBeat = Math.floor((currentBeat + previewBeats) + 1e-9);
  if (lastBeat - firstBeat > 256) lastBeat = firstBeat + 256;
  for (var b = firstBeat; b <= lastBeat; b++) {
    var by = judgementY - (b - currentBeat) * ppb;
    if (by < waterfallTop - 0.01 || by > keyboardY + 0.01) continue;
    var isBar = (((b % beatsPerBar) + beatsPerBar) % beatsPerBar) === 0;
    beats.push({ beat: b, y: by, isBar: isBar });
    if (isBar) barLabels.push({ beat: b, y: by, bar: Math.floor(b / beatsPerBar) + 1, text: String(Math.floor(b / beatsPerBar) + 1) });
  }
  var verticals = keyboard._verticals;
  if (!verticals) {
    verticals = [];
    for (var vi = 0; vi < keyboard.whiteKeys.length; vi++) {
      var vk = keyboard.whiteKeys[vi];
      verticals.push({ x: vk.x, pitch: vk.pitch, octave: vk.pitch % 12 === 0 });
    }
    try { Object.defineProperty(keyboard, '_verticals', { value: verticals, enumerable: false }); }
    catch (e) { /* 缓存失败只影响重算，不改变输出 */ }
  }

  // ---- 循环折返：紫色虚线；后续轮次降低明度；只给最近的折返点铺一次字 ----
  var loopMarkers = [];
  var rawMarkers = Array.isArray(input.loopMarkers) ? input.loopMarkers : [];
  for (var mi = 0; mi < rawMarkers.length; mi++) {
    var rm = rawMarkers[mi];
    if (!rm || typeof rm !== 'object') continue;
    var mb = vmNum(rm.beat, NaN);
    if (!isFinite(mb)) continue;
    var my = judgementY - (mb - currentBeat) * ppb;
    if (my < waterfallTop - 0.5 || my > keyboardY + 0.5) continue;
    var round = vmNum(rm.round, 0);
    loopMarkers.push({
      beat: mb, nextBeat: vmNum(rm.nextBeat, mb), round: round,
      y: vmClamp(my, waterfallTop, keyboardY),
      dim: round > 0, showLabel: false,
    });
  }
  loopMarkers.sort(function (a, b2) {
    if (a.beat !== b2.beat) return a.beat - b2.beat;
    return a.round - b2.round;
  });
  if (loopMarkers.length > 0 && loopMarkers.length <= 4) loopMarkers[0].showLabel = true;

  // ---- 越界提示：每端只给最近的越界音名与额外数量 ----
  function buildHint(bucket, direction) {
    var keys = [];
    for (var hk in bucket) {
      if (Object.prototype.hasOwnProperty.call(bucket, hk)) keys.push(Number(hk));
    }
    if (!keys.length) return null;
    keys.sort(function (a, b3) { return a - b3; });
    var nearest = direction === 'below' ? keys[keys.length - 1] : keys[0];
    return {
      direction: direction, pitch: nearest, name: vmNoteName(nearest),
      extra: keys.length - 1,
    };
  }
  var belowHint = buildHint(hintBelow, 'below');
  var aboveHint = buildHint(hintAbove, 'above');
  var outOfRangeBelow = belowHint ? [belowHint] : [];
  var outOfRangeAbove = aboveHint ? [aboveHint] : [];
  var outOfRangeHints = outOfRangeBelow.concat(outOfRangeAbove);

  return {
    bounds: { x: x, y: y, width: width, height: height },
    waterfall: {
      top: waterfallTop, judgementY: judgementY, keyboardY: keyboardY,
      height: waterfallHeight, futureHeight: judgementY - waterfallTop,
      passedHeight: passedHeight, passedTop: judgementY, passedBottom: keyboardY,
      pixelsPerBeat: ppb, passedBeats: passedBeats,
    },
    keyboard: keyboard,
    keyboardY: keyboardY,
    keyboardHeight: keyboardHeight,
    judgementY: judgementY,
    currentBeat: currentBeat,
    previewBeats: previewBeats,
    beatsPerBar: beatsPerBar,
    displayMode: displayMode,
    liveSet: liveSet,
    livePitches: livePitches,
    targetRoles: targetRoles,
    blocks: blocks,
    sustainBeams: sustainBeams,
    trailBeams: trailBeams,
    beats: beats,
    barLabels: barLabels,
    verticals: verticals,
    loopActive: !!input.loopActive,
    loopMarkers: loopMarkers,
    outOfRangeHints: outOfRangeHints,
    outOfRangeBelow: outOfRangeBelow,
    outOfRangeAbove: outOfRangeAbove,
  };
}

/*
 * 视觉拍位插值：仅播放中、样本时间有效且未过期时按宿主 BPM 插值；循环内回绕。
 * 不参与任何 MIDI/判定；超过 VM_MAX_EXTRAPOLATE_MS 未更新时回落到样本拍位，不快进。
 * 返回 { beat, interpolated, wrapped, stale, ageMs }
 */
function vmDisplayBeat(snap, nowMs) {
  var out = { beat: 0, interpolated: false, wrapped: false, stale: false, ageMs: 0 };
  if (!snap) return out;
  var baseBeat = vmNum(snap.beat, 0);
  out.beat = baseBeat;
  if (!vmTruthy(snap.playing)) return out;
  var t = vmNum(snap.t, NaN);
  var bpm = vmNum(snap.bpm, NaN);
  var now = vmNum(nowMs, NaN);
  if (!isFinite(t) || !isFinite(now) || !(bpm > 0)) { out.stale = true; return out; }
  var age = now - t;
  if (age < 0) { out.stale = true; return out; }
  out.ageMs = age;
  if (age > VM_MAX_EXTRAPOLATE_MS) { out.stale = true; return out; }
  var beat = baseBeat + age * bpm / 60000;
  out.interpolated = true;
  var ls = vmNum(snap.loopStart, 0);
  var le = vmNum(snap.loopEnd, 0);
  if (vmTruthy(snap.loop) && le - ls > 1e-9 && baseBeat >= ls - 1e-9 && baseBeat < le + 1e-9) {
    var len = le - ls;
    if (beat >= le - 1e-9) {
      beat = ls + ((beat - ls) % len);
      out.wrapped = true;
    }
  }
  out.beat = beat;
  return out;
}

/*
 * 逐键起音反馈的纯计时视图。当前音域内每键只保留最新事件（按 t，其次 seq）。
 * 符号：620ms 清晰 + 320ms 淡出，共 940ms；命中另有约 340ms 扩散环与短促亮芯。
 * 返回 { symbols: [...], trails: [...] }
 */
function vmComputeFeedback(onsets, trails, nowMs, keyboardSize) {
  var range = vmKeyboardRange(keyboardSize);
  var now = vmNum(nowMs, 0);
  var byPitch = {};
  var list = Array.isArray(onsets) ? onsets : [];
  for (var i = 0; i < list.length; i++) {
    var ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    var pitch = vmNum(ev.pitch, NaN);
    var t = vmNum(ev.t, NaN);
    if (!isFinite(t) || pitch % 1 !== 0 || pitch < range.lowKey || pitch > range.highKey) continue;
    if (ev.kind !== 'hit' && ev.kind !== 'early' && ev.kind !== 'late') continue;
    var seq = vmNum(ev.seq, -1);
    var cur = byPitch[pitch];
    if (!cur || t > cur.t || (t === cur.t && seq >= cur.seq)) {
      byPitch[pitch] = {
        pitch: pitch, kind: ev.kind, accent: vmTruthy(ev.accent),
        seq: seq, t: t, targetKey: ev.targetKey !== undefined ? String(ev.targetKey) : '',
      };
    }
  }
  var symbols = [];
  for (var pk in byPitch) {
    if (!Object.prototype.hasOwnProperty.call(byPitch, pk)) continue;
    var e = byPitch[pk];
    var age = now - e.t;
    if (age < 0) age = 0;
    if (age >= VM_SYMBOL_TOTAL_MS) continue;
    var opacity = age <= VM_SYMBOL_CLEAR_MS ? 1 : 1 - (age - VM_SYMBOL_CLEAR_MS) / VM_SYMBOL_FADE_MS;
    if (!(opacity > 0)) continue;
    var ring = null;
    if (e.kind === 'hit' && age < VM_RING_MS) {
      var progress = age / VM_RING_MS;
      ring = { progress: progress, radius: 5 + 13 * progress, alpha: 1 - progress };
    }
    var flash = 0;
    if (age < VM_FLASH_MS && (e.kind === 'hit' || e.accent)) flash = 1 - age / VM_FLASH_MS;
    symbols.push({
      pitch: e.pitch, kind: e.kind, accent: e.accent, seq: e.seq, t: e.t,
      targetKey: e.targetKey, age: age, opacity: opacity,
      phase: age <= VM_SYMBOL_CLEAR_MS ? 'clear' : 'fade',
      ring: ring, flash: flash,
    });
  }
  symbols.sort(function (a, b) { return a.pitch - b.pitch; });

  var trailOut = [];
  var rawTrails = vmNormalizeTrails(trails);
  for (var j = 0; j < rawTrails.length; j++) {
    var tr = rawTrails[j];
    if (tr.pitch % 1 !== 0 || tr.pitch < range.lowKey || tr.pitch > range.highKey) continue;
    var tAge = now - tr.endedAt;
    if (tAge < 0) tAge = 0;
    if (tAge >= VM_TRAIL_MS) continue;
    var alpha = 1 - tAge / VM_TRAIL_MS;
    if (!(alpha > 0)) continue;
    trailOut.push({
      key: tr.key, targetId: tr.targetId, pitch: tr.pitch, role: tr.role,
      onsetBeat: tr.onsetBeat, endBeat: tr.endBeat, endedAt: tr.endedAt,
      age: tAge, alpha: alpha,
    });
  }
  trailOut.sort(function (a, b) {
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0);
  });
  return { symbols: symbols, trails: trailOut };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PRACTICE_LOW_KEY: VM_KEYBOARD_RANGES[49].lowKey,
    PRACTICE_HIGH_KEY: VM_KEYBOARD_RANGES[49].highKey,
    vmKeyboardRange: vmKeyboardRange,
    VM_TOP_BAR_HEIGHT: VM_TOP_BAR_HEIGHT,
    vmKeyboardHeight: vmKeyboardHeight,
    VM_JUDGEMENT_RATIO: VM_JUDGEMENT_RATIO,
    VM_SYMBOL_CLEAR_MS: VM_SYMBOL_CLEAR_MS,
    VM_SYMBOL_FADE_MS: VM_SYMBOL_FADE_MS,
    VM_SYMBOL_TOTAL_MS: VM_SYMBOL_TOTAL_MS,
    VM_RING_MS: VM_RING_MS,
    VM_TRAIL_MS: VM_TRAIL_MS,
    VM_MAX_EXTRAPOLATE_MS: VM_MAX_EXTRAPOLATE_MS,
    noteName: vmNoteName,
    isBlackKey: isBlackKey,
    roleGlyph: roleGlyph,
    buildKeyboardLayout: buildKeyboardLayout,
    buildPracticeView: buildPracticeView,
    vmDisplayBeat: vmDisplayBeat,
    vmComputeFeedback: vmComputeFeedback,
    clearCaches: vmClearCaches,
    VM_READY_TOKEN: VM_READY_TOKEN,
  };
}


/* ===== practice-ui.js ===== */
/* global mgraphics, outlet, Date, Task, MaxString */

/*
 * YL 练琴 浮窗 UI（Max v8ui / mgraphics，PRD2 M2）。
 *
 * 只负责绘制与点击命令；权威状态全部由核心通过消息推送：
 *   收：ylframe(命名缓冲区、序号) 或 ylsnap(JSON 最新状态)、ylwin(JSON 可见目标窗口)、
 *       yltracks(JSON 轨道清单)、yldiag(JSON 诊断，仅诊断展开时)
 *   发：outlet(0, 'cmd', ...)：uiHello / uiAck seq /
 *       set <key> <value> / panic / applyRoles <JSON> / settingsOpen 1|0 / diag 1|0 / retry
 *
 * 所有 MIDI、判定与时间权威都在核心；这里只用 Date.now 做视觉插值与反馈淡出。
 * 只使用旧 UI 验证过的 mgraphics 基础调用；路径/圆形/渐变均为带特性检测的可选路径，
 * 不可用时回退到 rectangle + fill 的纯实色绘制。
 */

mgraphics.init();
mgraphics.autofill = 0;
mgraphics.relative_coords = 0;

// ---------------------------------------------------------------- 常量与颜色

var UI_TOP_H = 48;              // 顶栏 44–52 逻辑像素
var UI_FONT = typeof max !== 'undefined' && /^win/i.test(max.os) ? 'Microsoft YaHei' : 'PingFang SC';
var UI_COMPACT_W = 900;         // 窄窗：预览移入设置、伴弹缩写为「伴弹」
var UI_SCROLL_STEP = 112;       // 设置页滚动步长（像素）
var UI_HELLO_GAP_MS = 250;      // 停绘超过该时长（< 核心 280ms 帧租约）后重新报到
var UI_FEEDBACK_GAP_MS = 400;   // 相邻快照到达/采样间隔超过该值视为间断，丢弃旧光效与余光
var UI_DIAG_MAX_LINES = 60;
var UI_TRACK_ROW_H = 38;
var UI_CHIP_H = 28;
var UI_MARGIN = 12;

function uiRgb(hex, a) {
  return [
    ((hex >> 16) & 255) / 255,
    ((hex >> 8) & 255) / 255,
    (hex & 255) / 255,
    a === undefined ? 1 : a
  ];
}

var C = {
  bg: uiRgb(0x1B1F24),            // 底板
  topbar: uiRgb(0x10151B),
  waterfall: uiRgb(0x151B23),     // 瀑布
  passed: uiRgb(0x101823),        // 经过区
  panel: uiRgb(0x151B22),         // 设置浮层
  border: uiRgb(0x323C47),
  beat: uiRgb(0x2C343C),          // 拍线
  bar: uiRgb(0x4A5560),           // 小节线
  loop: uiRgb(0xC59BF0),          // 循环
  left: uiRgb(0x5AB0FF),          // 左手
  right: uiRgb(0xF0A35A),         // 右手
  unsplit: uiRgb(0xAAB3BF),       // 未分手
  whiteKey: uiRgb(0xE5E9E9),
  blackKey: uiRgb(0x252A30),
  live: uiRgb(0x91D6BC),          // 实按薄荷
  hit: uiRgb(0x46FFCA),           // 准时
  early: uiRgb(0x66DEFF),         // 偏早
  late: uiRgb(0xFFBA67),          // 偏晚
  whiteStroke: uiRgb(0x3A434E),
  blackStroke: uiRgb(0x4A5560),
  keyLabel: uiRgb(0x3D4854),
  text: uiRgb(0xE6ECF2),
  muted: uiRgb(0x9DAAB8),
  dim: uiRgb(0x6B7886),
  dark: uiRgb(0x11161C),
  btn: uiRgb(0x27313D),
  btnBorder: uiRgb(0x3D4957),
  btnText: uiRgb(0xCCD6DF),
  btnOn: uiRgb(0x22443F),
  btnOnBorder: uiRgb(0x78E4C1),
  dangerText: uiRgb(0xFF988E),
  disabledText: uiRgb(0x697787),
  primary: uiRgb(0x88EAC8),
  selectedBg: uiRgb(0x23384D),
  warn: uiRgb(0xF0A35A)
};

// ---------------------------------------------------------------- 权威/界面状态

var snap = null;                // 归一后的最新 ylsnap
var winData = null;             // 最新 ylwin：{id, version, occurrences, loopActive, loopInfo, loopMarkers}
var tracksData = null;          // {tracks, pendingCount}
var tracksLoaded = false;
var uiTracksFromSnap = false;
var uiTracksRev = 0;
var uiDraftRev = 0;
var uiLocalRev = 0;
var uiDiagRev = 0;
var uiDiagData = null;

var hitRegions = [];            // 当前可点击热区（由布局缓存生成；尺寸/状态变化才重建）
var uiLayout = null;            // 当前界面布局缓存
var uiLastView = null;          // 最近一次 paint 的视图模型（测试/诊断只读）
var uiLastFeedback = null;      // 最近一次 paint 的反馈计时视图（只读）
var uiLastDisplay = null;       // 最近一次 paint 的拍位插值结果（只读）
var uiLastPaintAt = null;
var lastAckedSeq = null;

var settingsOpen = false;
var diagOpen = false;
var settingsDraft = {};         // 轨道角色草稿：key -> role（完成才提交）
var settingsSelected = '';      // 设置页选中的轨道（查看全名）
var settingsScroll = 0;
var settingsScrollMax = 0;
var uiAppliedDraft = null;
var uiAppliedRev = -1;

var uiLastSnapTracksJson = '';
var uiTextCache = {};
var uiTextCacheCount = 0;

// 反馈运行态（纯视觉，按快照 diff 推进；不参与任何判定）
var uiOnsets = {};              // pitch -> {seq,pitch,kind,accent,targetKey,t}
var uiTrails = [];              // [{key,targetId,pitch,role,onsetBeat,endBeat,endedAt}]
var uiActiveSustains = {};      // key -> sustain（来自上一份快照）
var uiLastEpoch = null;
var uiLastSnapWallAt = null;    // 上一份已处理快照的到达墙钟
var uiLastSnapT = null;         // 上一份已处理快照的采样时间戳 t

// v0.3 自适应降级（只由实际 paint 耗时与播放帧间隔驱动；核心只负责按报告降低送帧频率）。
// 阈值是首轮工程值，需在真机标定；即使降级，键位、时值、判定线、三种计时符号与实按填充仍完整。
var UI_PAINT_WARN_MS = 8;
var UI_PAINT_BAD_MS = 14;
var UI_INTERVAL_WARN_MS = 24;
var UI_INTERVAL_BAD_MS = 34;
var UI_FAST_PAINT_MS = 6;
// 恢复时校验“降级档自身的送帧节奏之外没有外部拖慢”：1 级核心按 20ms 送帧，2 级按 33ms。
var UI_RECOVER_MAX_INTERVAL_1 = 23;
var UI_RECOVER_MAX_INTERVAL_2 = 36;
var UI_RECOVER_FRAMES = 40;
// 恢复前按本档实测耗时估算上一档开销的名义倍率（正常档/1 级 ≈ 1.75，1 级/2 级 ≈ 1.5）。
// 不使用降级瞬间可能含瞬时尖峰的 EWMA 作为永久参考；若试探恢复后在 120 帧内
// 又跌回同档，说明名义倍率偏低，直接把该档倍率升至保守上限，避免反复试探。
var UI_RECOVER_FACTOR_1 = 1.75;
var UI_RECOVER_FACTOR_2 = 1.5;
var UI_RECOVER_GUARD_FRAMES = 120;
var UI_RECOVER_BACKOFF_FRAMES = 120;
var UI_RECOVER_RECHECK_FRAMES = 600;
var UI_RAW_SLOW_FRAMES = 4;
var UI_FACTOR_MAX = 2.2;
var uiDegradeLevel = 0;
var uiPerf = {
  paints: 0, paintEwma: 0, intervalEwma: 0, lastPaintAt: null,
  lastPaintMs: 0, lastIntervalMs: 0, maxPaintMs: 0,
  playFrames: 0, over25: 0, slowIntervals: 0, maxIntervalMs: 0,
  slowStreak: 0, fastStreak: 0, degrade: 0, recoveries: 0, downgrades: 0,
  levelPaintMs: [0, 0, 0], paintFactor: [1, UI_RECOVER_FACTOR_1, UI_RECOVER_FACTOR_2],
  recoveryGuardUntil: [0, 0, 0], recoveryBackoffUntil: [0, 0, 0],
  levelRawSlowFrames: [0, 0, 0],
};

// ---------------------------------------------------------------- 基础绘制

function uiWithAlpha(c, a) {
  return [c[0], c[1], c[2], a];
}

function uiMix(c0, c1, t) {
  return [
    c0[0] + (c1[0] - c0[0]) * t,
    c0[1] + (c1[1] - c0[1]) * t,
    c0[2] + (c1[2] - c0[2]) * t,
    (c0[3] === undefined ? 1 : c0[3]) + ((c1[3] === undefined ? 1 : c1[3]) - (c0[3] === undefined ? 1 : c0[3])) * t
  ];
}

function uiLighten(c, t) {
  return uiMix(c, [1, 1, 1, c[3] === undefined ? 1 : c[3]], t);
}

function uiRoleColor(role) {
  if (role === 'left') return C.left;
  if (role === 'right') return C.right;
  return C.unsplit;
}

function fillRect(x, y, w, h, color) {
  if (!(w > 0) || !(h > 0)) return;
  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3] === undefined ? 1 : color[3]);
  mgraphics.rectangle(x, y, w, h);
  mgraphics.fill();
}

function strokeRect(x, y, w, h, color, lw) {
  if (!(w > 0) || !(h > 0)) return;
  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3] === undefined ? 1 : color[3]);
  mgraphics.set_line_width(lw || 1);
  mgraphics.rectangle(x, y, w, h);
  mgraphics.stroke();
}

var uiFontSize = null;
function uiUseFont(size) {
  if (uiFontSize === size) return;
  if (uiFontSize === null) mgraphics.select_font_face(UI_FONT);
  uiFontSize = size;
  mgraphics.set_font_size(size);
}

function uiNow() {
  return Date.now();
}

// 文字测量缓存：按尺寸/内容失效（onresize 清空）；有上限，防止长会话无限增长。
function uiTextW(s, size) {
  s = String(s);
  var key = size + '\u0001' + s;
  if (Object.prototype.hasOwnProperty.call(uiTextCache, key)) return uiTextCache[key];
  if (uiTextCacheCount >= 1500) {
    uiTextCache = {};
    uiTextCacheCount = 0;
  }
  uiUseFont(size);
  var w = NaN;
  try {
    var m = mgraphics.text_measure(s);
    if (m && m.length) w = Number(m[0]);
  } catch (e) {
    w = NaN;
  }
  if (!isFinite(w) || w < 0) w = s.length * size * 0.62;
  uiTextCache[key] = w;
  uiTextCacheCount++;
  return w;
}

function textAt(s, x, baseline, size, color) {
  uiUseFont(size);
  mgraphics.set_source_rgba(color[0], color[1], color[2], color[3] === undefined ? 1 : color[3]);
  mgraphics.move_to(x, baseline);
  mgraphics.show_text(String(s));
}

function textCentered(s, cx, baseline, size, color) {
  var w = uiTextW(s, size);
  textAt(s, cx - w / 2, baseline, size, color);
}

function textRight(s, rightX, baseline, size, color) {
  var w = uiTextW(s, size);
  textAt(s, rightX - w, baseline, size, color);
}

function uiFitText(s, size, maxW) {
  s = String(s);
  if (!(maxW > 4)) return '';
  if (uiTextW(s, size) <= maxW) return s;
  var t = s;
  while (t.length > 1 && uiTextW(t + '…', size) > maxW) t = t.slice(0, -1);
  if (uiTextW(t + '…', size) > maxW) return '';
  return t + '…';
}

function uiWrapLines(s, size, maxW, maxLines) {
  s = String(s === null || s === undefined ? '' : s);
  var lines = [];
  var i = 0;
  while (i < s.length && lines.length < maxLines) {
    var line = '';
    while (i < s.length) {
      var ch = s.charAt(i);
      if (ch === '\n') { i++; break; }
      if (line.length > 0 && uiTextW(line + ch, size) > maxW) break;
      line += ch;
      i++;
    }
    lines.push(line);
  }
  if (i < s.length && lines.length > 0) {
    var last = lines[lines.length - 1];
    while (last.length > 1 && uiTextW(last + '…', size) > maxW) last = last.slice(0, -1);
    lines[lines.length - 1] = last + '…';
  }
  return lines;
}

function uiRoundFill(x, y, w, h, color, radius) {
  if (!(w > 0 && h > 0)) return;
  var d = Math.min(w, h, 2 * (radius || 8));
  if (typeof mgraphics.rectangle_rounded === 'function') {
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    mgraphics.rectangle_rounded(x, y, w, h, d, d);
    mgraphics.fill();
  } else {
    fillRect(x, y, w, h, color);
  }
}

function uiAddRound(cmds, x, y, w, h, c, radius) {
  cmds.push({ t: 'round', x: x, y: y, w: w, h: h, c: c, radius: radius });
}

// ---- 渐变（可选原生路径 + 纯矩形条带回退） ----

var uiGradientChecked = false;
var uiGradientNative = false;

function uiCanNativeGradient() {
  if (uiGradientChecked) return uiGradientNative;
  uiGradientChecked = true;
  try {
    uiGradientNative = typeof mgraphics.pattern_create_linear === 'function'
      && typeof mgraphics.pattern_add_color_stop_rgba === 'function'
      && typeof mgraphics.set_source === 'function';
  } catch (e) {
    uiGradientNative = false;
  }
  return uiGradientNative;
}

function uiTryNativeGradient(x, y, w, h, cTop, cBottom) {
  if (!uiCanNativeGradient()) return false;
  try {
    var pat = mgraphics.pattern_create_linear(x, y, x, y + h);
    if (!pat) return false;
    mgraphics.pattern_add_color_stop_rgba(pat, 0, cTop[0], cTop[1], cTop[2], cTop[3] === undefined ? 1 : cTop[3]);
    mgraphics.pattern_add_color_stop_rgba(pat, 1, cBottom[0], cBottom[1], cBottom[2], cBottom[3] === undefined ? 1 : cBottom[3]);
    mgraphics.set_source(pat);
    mgraphics.rectangle(x, y, w, h);
    mgraphics.fill();
    return true;
  } catch (e) {
    return false;
  }
}

function uiFillGradientV(x, y, w, h, cTop, cBottom, bands) {
  if (!(w > 0) || !(h > 0)) return;
  if (uiTryNativeGradient(x, y, w, h, cTop, cBottom)) return;
  var n = bands || Math.max(1, Math.min(6, Math.round(h / 8)));
  if (!(n >= 1)) n = 1;
  for (var i = 0; i < n; i++) {
    var t = n === 1 ? 0.5 : (i + 0.5) / n;
    var col = uiMix(cTop, cBottom, t);
    fillRect(x, y + h * i / n, w, h / n + 0.5, col);
  }
}

// ---- 形状（路径可用则走路径，否则用矩形步进近似） ----

function uiHasPath() {
  return typeof mgraphics.move_to === 'function'
    && typeof mgraphics.line_to === 'function'
    && typeof mgraphics.fill === 'function'
    && typeof mgraphics.stroke === 'function';
}

function uiDisc(cx, cy, r, color) {
  if (!(r > 0)) return;
  if (typeof mgraphics.ellipse === 'function') {
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    mgraphics.ellipse(cx - r, cy - r, 2 * r, 2 * r);
    mgraphics.fill();
    return;
  }
  var step = Math.max(1, r / 5);
  for (var dy = -r; dy <= r + 0.001; dy += step) {
    var hw = Math.sqrt(Math.max(0, r * r - dy * dy));
    fillRect(cx - hw, cy + dy - step / 2, hw * 2, step + 0.5, color);
  }
}

function uiRing(cx, cy, r, lw, color) {
  if (!(r > 0)) return;
  if (typeof mgraphics.ellipse === 'function') {
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    mgraphics.set_line_width(lw);
    mgraphics.ellipse(cx - r, cy - r, 2 * r, 2 * r);
    mgraphics.stroke();
    return;
  }
  var step = Math.max(1.5, r / 7);
  for (var dy = -r; dy <= r + 0.001; dy += step) {
    var hw = Math.sqrt(Math.max(0, r * r - dy * dy));
    var h = step + 0.4;
    fillRect(cx - hw - lw / 2, cy + dy - h / 2, lw, h, color);
    fillRect(cx + hw - lw / 2, cy + dy - h / 2, lw, h, color);
  }
  fillRect(cx - lw / 2, cy - r - lw / 2, lw, lw, color);
  fillRect(cx - lw / 2, cy + r - lw / 2, lw, lw, color);
}

function uiDiamond(cx, cy, r, color) {
  if (!(r > 0)) return;
  if (uiHasPath()) {
    try {
      mgraphics.set_source_rgba(color[0], color[1], color[2], color[3] === undefined ? 1 : color[3]);
      mgraphics.move_to(cx, cy - r);
      mgraphics.line_to(cx + r, cy);
      mgraphics.line_to(cx, cy + r);
      mgraphics.line_to(cx - r, cy);
      mgraphics.line_to(cx, cy - r);
      mgraphics.fill();
      return;
    } catch (e) { /* 回退到步进矩形 */ }
  }
  var step = Math.max(1, r / 5);
  for (var dy = -r; dy <= r + 0.001; dy += step) {
    var hw = Math.max(0, r - Math.abs(dy));
    if (hw > 0) fillRect(cx - hw, cy + dy - step / 2, hw * 2, step + 0.4, color);
  }
}

// 双折角：向上（early）或向下（late）。tipY 为单个折角的尖端 y。
function uiChevron(cx, tipY, w, h, up, color, lw) {
  var hw = w / 2;
  if (uiHasPath()) {
    try {
      mgraphics.set_source_rgba(color[0], color[1], color[2], color[3] === undefined ? 1 : color[3]);
      mgraphics.set_line_width(lw || 2);
      if (up) {
        mgraphics.move_to(cx - hw, tipY + h);
        mgraphics.line_to(cx, tipY);
        mgraphics.line_to(cx + hw, tipY + h);
      } else {
        mgraphics.move_to(cx - hw, tipY - h);
        mgraphics.line_to(cx, tipY);
        mgraphics.line_to(cx + hw, tipY - h);
      }
      mgraphics.stroke();
      return;
    } catch (e) { /* 回退到步进矩形 */ }
  }
  var rows = Math.max(4, Math.round(h));
  var thick = lw || 2;
  for (var j = 0; j <= rows; j++) {
    var t = j / rows;
    var ex = hw * t;
    var yy = up ? tipY + t * h : tipY - t * h;
    fillRect(cx - ex - thick / 2, yy - thick / 2, thick, thick + 0.4, color);
    fillRect(cx + ex - thick / 2, yy - thick / 2, thick, thick + 0.4, color);
  }
}

// ---------------------------------------------------------------- 消息与归一化

function uiParseJson(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    if (!v.length) return null;
    try { return JSON.parse(v); } catch (e) { return null; }
  }
  if (typeof v === 'object') return v;
  return null;
}

function uiTruthy(v) {
  return v === true || v === 1 || v === '1';
}

function uiNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function uiClamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function uiStr(v, fallback) {
  if (v === undefined || v === null) return fallback === undefined ? '' : fallback;
  return String(v);
}

function uiNormRole(v) {
  if (v === 'left' || v === 'right' || v === 'unsplit') return v;
  return 'none';
}

function uiNormHandMode(v) {
  if (v === 'leftOnly' || v === 'rightOnly' || v === 'both') return v;
  return 'both';
}

function uiNormPitches(list) {
  var out = [];
  var seen = {};
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length; i++) {
    var p = Number(list[i]);
    if (!isFinite(p)) continue;
    p = Math.round(p);
    if (p < 0 || p > 127) continue;
    if (seen[p]) continue;
    seen[p] = true;
    out.push(p);
  }
  return out;
}

function uiNormSustains(list) {
  var out = [];
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length; i++) {
    var s = list[i];
    if (!s || typeof s !== 'object') continue;
    var pitch = uiNum(s.pitch, NaN);
    var onset = uiNum(s.onsetBeat, NaN);
    var end = uiNum(s.endBeat, NaN);
    if (!isFinite(pitch) || !isFinite(onset) || !isFinite(end)) continue;
    if (pitch < 0 || pitch > 127) continue;
    var targetId = uiStr(s.targetId, '');
    var key = s.key !== undefined && s.key !== null ? String(s.key) : (targetId + ':' + onset + ':' + end + ':' + pitch);
    out.push({
      key: key, targetId: targetId, pitch: pitch, role: uiNormRole(s.role) === 'none' ? 'unsplit' : uiNormRole(s.role),
      onsetBeat: onset, endBeat: end
    });
  }
  return out;
}

function uiNormOnsets(list) {
  var out = [];
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length; i++) {
    var ev = list[i];
    if (!ev || typeof ev !== 'object') continue;
    if (ev.kind !== 'hit' && ev.kind !== 'early' && ev.kind !== 'late') continue;
    var pitch = uiNum(ev.pitch, NaN);
    if (!isFinite(pitch) || pitch < 0 || pitch > 127) continue;
    var evT = null;
    if (ev.t !== undefined && ev.t !== null) {
      var tn = Number(ev.t);
      if (isFinite(tn)) evT = tn;
    }
    out.push({
      seq: uiNum(ev.seq, -1), pitch: Math.round(pitch), kind: ev.kind,
      accent: uiTruthy(ev.accent),
      targetKey: uiStr(ev.targetKey, ''),
      t: evT
    });
  }
  return out;
}

function uiNormAction(a) {
  if (a === undefined || a === null) return '';
  if (typeof a === 'object') {
    return { label: uiStr(a.label, ''), cmd: uiStr(a.cmd !== undefined ? a.cmd : (a.action !== undefined ? a.action : a.type), '') };
  }
  return String(a);
}

function uiNormRoute(raw) {
  var out = { state: 'active', message: '' };
  if (typeof raw === 'string') {
    out.state = raw;
  } else if (raw && typeof raw === 'object') {
    out.state = uiStr(raw.state, 'active');
    out.message = uiStr(raw.message, '');
  }
  // 只有明确的 active 才允许绘制练习区；passive/未知状态一律按不可用处理（直通 + 重试）。
  if (out.state !== 'active' && out.state !== 'duplicate') out.state = 'unavailable';
  return out;
}

function uiNormStatus(raw) {
  var out = { code: '', text: '', action: '' };
  if (typeof raw === 'string') {
    out.code = raw;
  } else if (raw && typeof raw === 'object') {
    out.code = uiStr(raw.code, '');
    out.text = uiStr(raw.text, '');
    out.action = uiNormAction(raw.action);
  }
  return out;
}

function uiNormTrack(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.key === undefined || raw.key === null || raw.key === '') return null;
  var index = uiNum(raw.index, i);
  return {
    key: String(raw.key),
    index: index,
    name: raw.name !== undefined && raw.name !== null && String(raw.name) !== '' ? String(raw.name) : ('轨道 ' + (index + 1)),
    role: uiNormRole(raw.role),
    isPlayingTrack: uiTruthy(raw.isPlayingTrack),
    pending: uiTruthy(raw.pending),
    missing: uiTruthy(raw.missing)
  };
}

function uiNormTracks(list) {
  var out = [];
  var seen = {};
  if (!Array.isArray(list)) return out;
  for (var i = 0; i < list.length; i++) {
    var tr = uiNormTrack(list[i], i);
    if (!tr) continue;
    if (seen[tr.key]) continue;
    seen[tr.key] = true;
    out.push(tr);
  }
  return out;
}

function uiNormOccurrence(raw, i) {
  if (!raw) return null;
  var id, visualId, pitch, onset, end, role, velocity, copy, round;
  if (Array.isArray(raw)) {
    id = raw[0] !== undefined ? String(raw[0]) : 'o' + i;
    visualId = raw[1] !== undefined ? String(raw[1]) : id;
    pitch = uiNum(raw[2], NaN);
    onset = uiNum(raw[3], NaN);
    end = uiNum(raw[4], NaN);
    role = raw[5];
    velocity = uiNum(raw[6], 80);
    copy = uiTruthy(raw[7]);
    round = uiNum(raw[8], 0);
  } else if (typeof raw === 'object') {
    id = raw.id !== undefined ? String(raw.id) : (raw.visualId !== undefined ? String(raw.visualId) : 'o' + i);
    visualId = raw.visualId !== undefined ? String(raw.visualId) : id;
    pitch = uiNum(raw.pitch, NaN);
    onset = uiNum(raw.onsetBeat !== undefined ? raw.onsetBeat : raw.onset, NaN);
    end = uiNum(raw.endBeat !== undefined ? raw.endBeat : raw.end, NaN);
    role = raw.role;
    velocity = uiNum(raw.velocity, 80);
    copy = uiTruthy(raw.isPreviewCopy);
    round = uiNum(raw.roundIndex, 0);
  } else {
    return null;
  }
  if (!isFinite(pitch) || !isFinite(onset) || !isFinite(end)) return null;
  if (pitch < 0 || pitch > 127) return null;
  if (!(end > onset + 1e-9)) return null;
  var out = {
    id: id, visualId: visualId, pitch: Math.round(pitch), onsetBeat: onset, endBeat: end,
    role: (role === 'left' || role === 'right') ? role : 'unsplit',
    velocity: velocity, isPreviewCopy: copy, roundIndex: round
  };
  // 标记已按同一口径规范化：view-model 每帧直接复用，避免 640+ 个出现重复解析与分配。
  // 非枚举属性，不改变消息/比较结果。
  try {
    var readyToken = typeof VM_READY_TOKEN !== 'undefined' ? VM_READY_TOKEN : null;
    if (readyToken) Object.defineProperty(out, '_vmReady', { value: readyToken, enumerable: false });
  } catch (e) { /* 老引擎缺少 defineProperty 时仅失去复用优化 */ }
  return out;
}

function uiNormalizeSnap(raw, now) {
  var t = uiNum(raw.t, now);
  var hitMs = uiNum(raw.hitMs !== undefined ? raw.hitMs
    : (raw.effective && raw.effective.hitMs !== undefined ? raw.effective.hitMs : raw.effectiveHitMs), 40);
  var earlyLateMs = uiNum(raw.earlyLateMs !== undefined ? raw.earlyLateMs
    : (raw.effective && raw.effective.earlyLateMs !== undefined ? raw.effective.earlyLateMs : raw.effectiveEarlyLateMs), 150);
  var calibrationMs = uiNum(raw.calibrationMs !== undefined ? raw.calibrationMs
    : (raw.effective && raw.effective.calibrationMs !== undefined ? raw.effective.calibrationMs : raw.effectiveCalibrationMs), 0);
  hitMs = uiClamp(hitMs, 0, 2000);
  earlyLateMs = uiClamp(earlyLateMs, 0, 5000);
  if (hitMs > earlyLateMs) hitMs = earlyLateMs;
  calibrationMs = uiClamp(calibrationMs, -200, 200);
  var preview = Number(raw.previewBeats);
  if ([4, 8, 16].indexOf(preview) < 0) preview = 8;
  var bpm = uiNum(raw.bpm, 120);
  if (!(bpm > 0)) bpm = 120;
  var chartRaw = raw.chart && typeof raw.chart === 'object' ? raw.chart : {};
  var hidden = uiNum(raw.hiddenUnsplit, NaN);
  var seqNum = Number(raw.seq);
  return {
    seq: raw.seq === undefined || raw.seq === null || raw.seq === '' || !isFinite(seqNum) ? null : seqNum,
    t: t,
    beat: uiNum(raw.beat, 0),
    bpm: bpm,
    playing: uiTruthy(raw.playing),
    loop: uiTruthy(raw.loop),
    loopStart: uiNum(raw.loopStart, 0),
    loopEnd: uiNum(raw.loopEnd, 0),
    scoreVersion: uiNum(raw.scoreVersion, 0),
    winId: raw.winId === undefined ? null : raw.winId,
    playingTrackName: uiStr(raw.playingTrackName, ''),
    handMode: uiNormHandMode(raw.handMode),
    demoOn: uiTruthy(raw.demoOn),
    demoArmed: uiTruthy(raw.demoArmed),
    accompanyOn: uiTruthy(raw.accompanyOn),
    feedbackOn: raw.feedbackOn === undefined ? true : uiTruthy(raw.feedbackOn),
    previewBeats: preview,
    keyboardSize: vmKeyboardRange(Number(raw.keyboardSize)).keyboardSize,
    displayMode: raw.displayMode === 'notes' ? 'notes' : 'hands',
    hitMs: hitMs,
    earlyLateMs: earlyLateMs,
    calibrationMs: calibrationMs,
    livePitches: uiNormPitches(raw.livePitches),
    sustains: uiNormSustains(raw.sustains),
    onsets: uiNormOnsets(raw.onsets),
    feedbackEpoch: uiNum(raw.feedbackEpoch, 0),
    pendingCount: (function () {
      var pv = raw.pendingCount !== undefined && raw.pendingCount !== null ? raw.pendingCount : raw.pendingRoles;
      var pn = Number(pv);
      return isFinite(pn) && pv !== null && pv !== undefined ? Math.max(0, Math.round(pn)) : null;
    })(),
    route: uiNormRoute(raw.route),
    status: uiNormStatus(raw.status),
    chart: { total: uiNum(chartRaw.total, 0), visible: uiNum(chartRaw.visible, 0) },
    beatsPerBar: (function () {
      var bpb = Math.round(uiNum(raw.beatsPerBar, 4));
      return bpb >= 1 && bpb <= 32 ? bpb : 4;
    })(),
    hiddenUnsplit: isFinite(hidden) && hidden >= 0 ? Math.round(hidden) : null,
    tracks: Array.isArray(raw.tracks) ? uiNormTracks(raw.tracks) : null
  };
}

// ---------------------------------------------------------------- 反馈运行态

function uiResetFeedback() {
  uiOnsets = {};
  uiTrails = [];
  uiActiveSustains = {};
}

function uiSustainMap(list) {
  var map = {};
  for (var i = 0; i < list.length; i++) map[list[i].key] = list[i];
  return map;
}

function uiPushTrail(sus, endedAt, limit) {
  // 同 key 的旧余光被替换，最多保留当前键盘的键数。
  for (var i = uiTrails.length - 1; i >= 0; i--) {
    if (uiTrails[i].key === sus.key) uiTrails.splice(i, 1);
  }
  uiTrails.push({
    key: sus.key, targetId: sus.targetId, pitch: sus.pitch, role: sus.role,
    onsetBeat: sus.onsetBeat, endBeat: sus.endBeat, endedAt: endedAt
  });
  if (uiTrails.length > limit) {
    uiTrails.sort(function (a, b) { return a.endedAt - b.endedAt; });
    uiTrails = uiTrails.slice(uiTrails.length - limit);
  }
}

function uiIngestFeedback(next, now) {
  var tNow = next.t;
  if (next.route.state !== 'active') {
    uiResetFeedback();
    uiLastEpoch = next.feedbackEpoch;
    return;
  }
  if (!next.feedbackOn) {
    uiResetFeedback();
    uiLastEpoch = next.feedbackEpoch;
    return;
  }
  var epochChanged = uiLastEpoch !== null && next.feedbackEpoch !== uiLastEpoch;
  if (epochChanged) {
    // 定位/换手/换谱/急停等使旧匹配失效：清掉旧提示与余光，不为失效目标生成余光。
    uiResetFeedback();
  }

  // 逐键起音：onsets 是“当前仍应显示”的权威列表。
  // 列表里没有的键（含本轮无匹配被移除）立即清掉旧符号；同键只保留最新 seq；
  // 同一事件（同键同 seq）跨快照保留首次出现时间，避免每帧重置动画；
  // 核心若给事件自带 t 则优先用它。
  var nextOnsets = {};
  for (var i = 0; i < next.onsets.length; i++) {
    var ev = next.onsets[i];
    var same = nextOnsets[ev.pitch];
    if (same && ev.seq < same.seq) continue;
    var old = uiOnsets[ev.pitch];
    var startT = ev.t;
    if (startT === null) {
      if (old && old.seq === ev.seq && old.kind === ev.kind && old.targetKey === ev.targetKey) {
        startT = old.t;
      } else if (old && ev.t === null && old.t !== undefined && old.t !== null && ev.seq === old.seq) {
        startT = old.t;
      } else {
        startT = now;
      }
    }
    nextOnsets[ev.pitch] = {
      seq: ev.seq, pitch: ev.pitch, kind: ev.kind, accent: ev.accent,
      targetKey: ev.targetKey, t: startT
    };
  }
  uiOnsets = nextOnsets;

  // 持续重合：相对上一份快照消失的键 -> 开始 520ms 余光（从快照时刻起算）
  var newMap = uiSustainMap(next.sustains);
  if (!epochChanged) {
    for (var key in uiActiveSustains) {
      if (!Object.prototype.hasOwnProperty.call(uiActiveSustains, key)) continue;
      if (!newMap[key]) {
        uiPushTrail(uiActiveSustains[key], isFinite(tNow) ? tNow : now, next.keyboardSize);
      }
    }
  }
  uiActiveSustains = newMap;
  // 同一目标重新按住（或核心重发同 key）时，清掉它之前的余光，避免光束/余光叠加。
  for (var ti2 = uiTrails.length - 1; ti2 >= 0; ti2--) {
    if (newMap[uiTrails[ti2].key]) uiTrails.splice(ti2, 1);
  }

  // 过期清理（等待绘制的数量有界）
  for (var pk in uiOnsets) {
    if (!Object.prototype.hasOwnProperty.call(uiOnsets, pk)) continue;
    var age = now - uiOnsets[pk].t;
    if (age > 940) delete uiOnsets[pk];
  }
  var kept = [];
  for (var j = 0; j < uiTrails.length; j++) {
    var ta = now - uiTrails[j].endedAt;
    if (ta < 520) kept.push(uiTrails[j]);
  }
  uiTrails = kept;

  uiLastEpoch = next.feedbackEpoch;
}

// ---------------------------------------------------------------- 轨道草稿

function uiCurrentTracks() {
  if (tracksData && tracksData.tracks) return tracksData.tracks;
  if (snap && snap.tracks) return snap.tracks;
  return [];
}

function uiTrackBaseRole(track) {
  if (uiAppliedDraft && uiAppliedRev === uiTracksRev
      && Object.prototype.hasOwnProperty.call(uiAppliedDraft, track.key)) {
    return uiAppliedDraft[track.key];
  }
  return uiNormRole(track.role);
}

function uiEnsureDraft(force) {
  var tracks = uiCurrentTracks();
  if (force) {
    settingsDraft = {};
    uiDraftRev++;
  }
  var changed = false;
  for (var i = 0; i < tracks.length; i++) {
    var tr = tracks[i];
    if (!Object.prototype.hasOwnProperty.call(settingsDraft, tr.key)) {
      settingsDraft[tr.key] = uiTrackBaseRole(tr);
      changed = true;
    }
  }
  if (changed) uiDraftRev++;
}

// ---------------------------------------------------------------- 收发消息

function uiEmit(args) {
  if (typeof outlet !== 'function') return;
  // 常用 1–4 个参数走直接调用；避免依赖宿主 outlet 的 apply 行为。
  if (args.length === 1) { outlet(0, 'cmd', args[0]); return; }
  if (args.length === 2) { outlet(0, 'cmd', args[0], args[1]); return; }
  if (args.length === 3) { outlet(0, 'cmd', args[0], args[1], args[2]); return; }
  if (args.length === 4) { outlet(0, 'cmd', args[0], args[1], args[2], args[3]); return; }
  outlet.apply(null, [0, 'cmd'].concat(args));
}

function uiSendHello(resetFeedback) {
  if (resetFeedback) {
    // 重新报到（窗口重开/停绘超租约）视作新会话：先丢弃旧反馈时间线，
    // 防止把间断前的 sustain 当作“刚松手”生成 520ms 余光；新快照里的当前 sustain 仍按权威状态显示。
    uiResetFeedback();
    uiLastSnapWallAt = null;
    uiLastSnapT = null;
    uiPerfResetOnReconnect();
  }
  uiEmit(['uiHello']);
}

// 窗口重开/长时间停绘后：旧的降级结论与帧间隔不沿用；若此前在降级，通知核心恢复默认送帧间隔。
function uiPerfResetOnReconnect() {
  var was = uiPerf.degrade;
  uiPerf.paintEwma = 0;
  uiPerf.intervalEwma = 0;
  uiPerf.lastPaintAt = null;
  uiPerf.lastPaintMs = 0;
  uiPerf.lastIntervalMs = 0;
  uiPerf.maxPaintMs = 0;
  uiPerf.playFrames = 0;
  uiPerf.over25 = 0;
  uiPerf.slowIntervals = 0;
  uiPerf.maxIntervalMs = 0;
  uiPerf.slowStreak = 0;
  uiPerf.fastStreak = 0;
  uiPerf.degrade = 0;
  uiPerf.levelPaintMs = [0, 0, 0];
  uiPerf.paintFactor = [1, UI_RECOVER_FACTOR_1, UI_RECOVER_FACTOR_2];
  uiPerf.recoveryGuardUntil = [0, 0, 0];
  uiPerf.recoveryBackoffUntil = [0, 0, 0];
  uiPerf.levelRawSlowFrames = [0, 0, 0];
  uiDegradeLevel = 0;
  if (was > 0) uiEmit(['uiPerf', 0, 0, 0]);
}

// 核心闲置后只敲门。隐藏窗口不应在未 paint 时恢复数据流。
var uiWakeRequested = false;
function ylwake() {
  uiWakeRequested = true;
  uiRequestRedraw();
}

function uiRequestRedraw() {
  mgraphics.redraw();
}

function uiMaybeUpdateTracksFromSnap(list) {
  if (!list) return;
  if (tracksData && !uiTracksFromSnap) return; // 以单独的 yltracks 为准
  var json = '';
  try { json = JSON.stringify(list); } catch (e) { json = ''; }
  if (json === uiLastSnapTracksJson) return;
  uiLastSnapTracksJson = json;
  tracksData = { tracks: list, pendingCount: uiNum(tracksData && tracksData.pendingCount, 0) };
  tracksLoaded = true;
  uiTracksFromSnap = true;
  uiTracksRev++;
  uiEnsureDraft(false);
}

// 同一个缓冲区仅存最新帧。消息中不携带每帧变化的 JSON 符号。
var uiFrameReader = null;
var uiLoopWindows = new Map();
var uiLoopSize = 0;
var uiFrameSeq = 0;
function ylframe(name, seq) {
  var packet;
  try {
    if (!uiFrameReader || uiFrameReader.name !== name) {
      uiFrameReader = new MaxString();
      uiFrameReader.name = name;
      uiFrameSeq = 0;
      winData = null;
      uiLoopWindows.clear();
      uiLoopSize = 0;
    }
    if (seq <= uiFrameSeq) return;
    packet = JSON.parse(uiFrameReader.stringify());
    if (!packet || !packet.snap) throw new Error('invalid frame');
    if (packet.snap.seq !== seq) {
      uiEmit(['uiFrameRetry', seq, 0]);
      return;
    }
  } catch (e) {
    // 宿主没有相同的读写能力时，让核心从完整窗口恢复旧协议。
    uiEmit(['uiFrameRetry', seq, 1]);
    return;
  }
  if (packet.reset) {
    winData = null;
    uiLoopWindows.clear();
    uiLoopSize = 0;
  }
  if (packet.win) {
    ylwin(packet.win, true);
    if (winData && winData.loopActive && uiLoopWindows.size < 32
        && uiLoopSize + winData.occurrences.length <= 8192) {
      uiLoopWindows.set(winData.id, winData);
      uiLoopSize += winData.occurrences.length;
    }
  } else if (uiLoopWindows.has(packet.snap.winId)) {
    winData = uiLoopWindows.get(packet.snap.winId);
  }
  if (!winData || winData.id !== packet.snap.winId || winData.version !== packet.snap.scoreVersion) {
    uiEmit(['uiFrameRetry', seq, 0]);
    return;
  }
  uiFrameSeq = seq;
  ylsnap(packet.snap);
}

function ylsnap(json) {
  var raw = uiParseJson(json);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  var now = uiNow();
  var next = uiNormalizeSnap(raw, now);
  // 相邻快照间隔过大（到达墙钟或快照采样时间任一超过阈值）：先丢弃旧反馈时间线再处理新快照。
  // 这样长间隔/后台返回不会把旧 sustain 误判为松手生成余光，也不会补播过期符号；
  // 新快照自身携带的 sustains/onsets 仍正常进入状态。
  var snapshotGapStale = false;
  if (uiLastSnapWallAt !== null && now - uiLastSnapWallAt > UI_FEEDBACK_GAP_MS) snapshotGapStale = true;
  if (uiLastSnapT !== null && isFinite(next.t) && isFinite(uiLastSnapT)
      && Math.abs(next.t - uiLastSnapT) > UI_FEEDBACK_GAP_MS) snapshotGapStale = true;
  if (snapshotGapStale) uiResetFeedback();
  uiLastSnapWallAt = now;
  uiLastSnapT = next.t;
  if (snap && snap.keyboardSize !== next.keyboardSize) uiResetFeedback();
  snap = next;
  uiIngestFeedback(next, now);
  if (next.tracks) uiMaybeUpdateTracksFromSnap(next.tracks);
  if (next.pendingCount !== null && tracksData && tracksData.pendingCount !== next.pendingCount) {
    tracksData.pendingCount = next.pendingCount;
    uiTracksRev++;
  }
  if (next.route.state === 'duplicate' && settingsOpen) {
    settingsOpen = false;
    diagOpen = false;
    settingsDraft = {};
    settingsSelected = '';
    settingsScroll = 0;
    uiLocalRev++;
  }
  uiRequestRedraw();
}

function ylwin(json, grouped) {
  var raw = uiParseJson(json);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  if (!Array.isArray(raw.occurrences)) return; // 缺字段的坏窗口不误清当前画面
  var version = uiNum(raw.version, NaN);
  var id = raw.id;
  var idNum = Number(id);
  if (winData) {
    if (isFinite(version) && isFinite(winData.versionN)) {
      if (version < winData.versionN) return;
      if (version === winData.versionN && isFinite(idNum) && isFinite(winData.idN) && idNum < winData.idN) return;
    }
  }
  var occ = [];
  var list = Array.isArray(raw.occurrences) ? raw.occurrences : [];
  for (var i = 0; i < list.length; i++) {
    var o = uiNormOccurrence(list[i], i);
    if (o) occ.push(o);
  }
  var markers = [];
  var rawMarkers = Array.isArray(raw.loopMarkers) ? raw.loopMarkers : [];
  for (var m = 0; m < rawMarkers.length; m++) {
    var rm = rawMarkers[m];
    if (!rm || typeof rm !== 'object') continue;
    var beat = uiNum(rm.beat, NaN);
    if (!isFinite(beat)) continue;
    markers.push({
      beat: beat,
      nextBeat: uiNum(rm.nextBeat, beat),
      round: uiNum(rm.round, 0)
    });
  }
  winData = {
    id: id, idN: isFinite(idNum) ? idNum : NaN,
    version: version, versionN: isFinite(version) ? version : NaN,
    occurrences: occ, prepared: vmPrepareWindow(occ),
    loopActive: uiTruthy(raw.loopActive),
    loopInfo: raw.loopInfo && typeof raw.loopInfo === 'object' ? raw.loopInfo : null,
    loopMarkers: markers
  };
  if (!grouped) uiRequestRedraw();
}

function yltracks(json) {
  var raw = uiParseJson(json);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  if (!Array.isArray(raw.tracks)) return;
  var tracks = uiNormTracks(raw.tracks);
  tracksData = { tracks: tracks, pendingCount: uiNum(raw.pendingCount, 0) };
  tracksLoaded = true;
  uiTracksFromSnap = false;
  uiTracksRev++;
  uiEnsureDraft(false);
  if (settingsSelected) {
    var found = false;
    for (var i = 0; i < tracks.length; i++) if (tracks[i].key === settingsSelected) found = true;
    if (!found) settingsSelected = '';
  }
  uiRequestRedraw();
}

function yldiag(json) {
  var raw = uiParseJson(json);
  if (raw === null || raw === undefined) return;
  uiDiagData = raw;
  uiDiagRev++;
  if (settingsOpen && diagOpen) uiRequestRedraw();
}

// ---------------------------------------------------------------- 布局构建

function uiAddRect(cmds, x, y, w, h, c) {
  if (w > 0 && h > 0) cmds.push({ t: 'rect', x: x, y: y, w: w, h: h, c: c });
}

function uiAddStroke(cmds, x, y, w, h, c, lw) {
  cmds.push({ t: 'stroke', x: x, y: y, w: w, h: h, c: c, lw: lw || 1 });
}

function uiAddText(cmds, s, x, baseline, size, c) {
  cmds.push({ t: 'text', s: String(s), x: x, y: baseline, size: size, c: c });
}

function uiExecCmds(cmds) {
  for (var i = 0; i < cmds.length; i++) {
    var cmd = cmds[i];
    if (cmd.t === 'round') uiRoundFill(cmd.x, cmd.y, cmd.w, cmd.h, cmd.c, cmd.radius);
    else if (cmd.t === 'icon') uiIcon(cmd);
    else if (cmd.t === 'rect') fillRect(cmd.x, cmd.y, cmd.w, cmd.h, cmd.c);
    else if (cmd.t === 'stroke') strokeRect(cmd.x, cmd.y, cmd.w, cmd.h, cmd.c, cmd.lw);
    else if (cmd.t === 'text') textAt(cmd.s, cmd.x, cmd.y, cmd.size, cmd.c);
  }
}

// 图标与底色都随布局缓存回放，不能在计算布局时直接画到画布。
function uiIcon(cmd) {
  var x = cmd.x, y = cmd.y, c = cmd.c;
  if (cmd.name === 'play') {
    if (!uiHasPath()) { fillRect(x - 3, y - 4, 7, 8, c); return; }
    mgraphics.set_source_rgba(c[0], c[1], c[2], 1);
    mgraphics.move_to(x - 4, y - 6);
    mgraphics.line_to(x + 6, y);
    mgraphics.line_to(x - 4, y + 6);
    mgraphics.fill();
  } else if (cmd.name === 'stop') {
    uiRoundFill(x - 5, y - 5, 10, 10, c, 2);
  } else if (cmd.name === 'sliders') {
    for (var i = -1; i <= 1; i++) {
      fillRect(x - 7, y + i * 5 - 0.75, 14, 1.5, c);
      uiRoundFill(x + (i ? -5 : 1), y + i * 5 - 2.5, 5, 5, c, 3);
    }
  } else if (cmd.name === 'keys') {
    for (var j = -2; j <= 2; j++) {
      var h = [8, 16, 24, 12, 18][j + 2];
      uiRoundFill(x + j * 5 - 1.5, y - h / 2, 3, h, c, 2);
    }
  }
}

function uiDrawButton(cmds, x, y, w, h, label, kind, font, icon) {
  var fs = font || 13;
  var fg = C.btnText, bg = null;
  if (kind === 'primary' || kind === 'demoOn') { bg = C.primary; fg = C.dark; }
  else if (kind === 'on') { bg = C.btnOn; fg = C.primary; }
  else if (kind === 'accompOn') { bg = C.right; fg = C.dark; }
  else if (kind === 'danger') fg = C.dangerText;
  else if (kind === 'disabled') fg = C.disabledText;
  else if (kind === 'normal') bg = C.btn;
  if (bg) uiAddRound(cmds, x, y, w, h, bg, h / 2);
  var tx = x + (w - uiTextW(label, fs) - (icon ? 22 : 0)) / 2;
  if (icon) cmds.push({ t: 'icon', x: tx + 7, y: y + h / 2, name: icon, c: fg });
  uiAddText(cmds, label, tx + (icon ? 22 : 0), y + h / 2 + fs * 0.35, fs, fg);
}

function uiNextPreview(cur) {
  if (cur === 4) return 8;
  if (cur === 8) return 16;
  return 4;
}

// 手势热区与绘制共用一份几何。首次选轨时不重复显示通向同一页面的设置入口。
function uiLayoutTopbar(L, W, s) {
  var cmds = L.topCmds;
  uiAddRect(cmds, 0, 0, W, UI_TOP_H, C.topbar);
  uiAddRect(cmds, 0, UI_TOP_H - 1, W, 1, C.border);
  var compact = W < UI_COMPACT_W, narrow = W < 640;
  var pad = narrow ? 4 : 16, gap = narrow ? 2 : 10;
  var right = W - pad;
  function control(x, w, label, kind, action, a, b, icon) {
    var active = kind === 'on' || kind === 'demoOn' || kind === 'accompOn';
    var r = { x:x, y:8, w:w, h:32, label:label, kind:kind, active:active,
      enabled:true, action:action, a:a, b:b };
    uiDrawButton(cmds, x, 8, w, 32, label, kind, 13, narrow ? null : icon);
    L.topbarButtons.push(r);
    L.hits.push(r);
  }
  function end(w, label, kind, action, a, b, icon) {
    right -= w;
    control(right, w, label, kind, action, a, b, icon);
    right -= gap;
  }
  end(narrow ? 40 : 72, '急停', 'danger', 'panic', null, null, 'stop');
  var empty = s.status.code === 'no_tracks' && !s.demoOn && !s.accompanyOn;
  if (!empty || !uiStatusModel(s).button || settingsOpen) {
    end(narrow ? 40 : 76, '设置', settingsOpen ? 'on' : 'plain', 'settingsToggle', null, null, 'sliders');
  }
  if (!compact && !empty && !settingsOpen) end(64, s.previewBeats + ' 拍', 'plain', 'set', 'previewBeats', uiNextPreview(s.previewBeats));
  var start = right;
  if (!empty && W >= 300) {
    var handW = narrow ? 36 : 56, demoW = narrow ? 42 : 84;
    var accW = s.handMode === 'both' ? 0 : (narrow ? 42 : compact ? 56 : 92);
    var total = handW * 3 + gap + demoW + (accW ? gap + accW : 0);
    start = Math.min(right - total, Math.round((W - total) / 2));
    uiAddRound(cmds, start, 7, handW * 3, 34, C.bg, 17);
    var modes = ['both', 'leftOnly', 'rightOnly'];
    for (var i = 0; i < modes.length; i++) {
      control(start + i * handW, handW, ['双手', '左手', '右手'][i],
        s.handMode === modes[i] ? 'on' : 'plain', 'set', 'handMode', modes[i]);
    }
    var dx = start + handW * 3 + gap;
    control(dx, demoW, '示范', s.demoOn ? 'demoOn' : 'normal', 'set', 'demoOn', s.demoOn ? 0 : 1, s.demoOn ? 'stop' : 'play');
    if (accW) control(dx + demoW + gap, accW, compact ? '伴弹' : s.handMode === 'leftOnly' ? '右手伴弹' : '左手伴弹',
      s.accompanyOn ? 'accompOn' : 'normal', 'set', 'accompanyOn', s.accompanyOn ? 0 : 1);
  }
  if (start > pad + 68) {
    cmds.push({ t:'icon', name:'keys', x:pad + 12, y:24, c:C.primary });
    uiAddText(cmds, uiFitText(s.playingTrackName || '练琴', 14, start - pad - 44), pad + 36, 29, 14, C.text);
  }
}

// 中央状态：常态无横幅；只有空态/缺失/错误给一条短消息与一个有效动作
function uiStatusModel(s) {
  var st = s.status || { code: '', text: '', action: '' };
  var code = String(st.code || '').toLowerCase();
  if (!code || code === 'ok' || code === 'hidden_unsplit' || code === 'no_input'
      || code === 'stopped' || code === 'silent' || code === 'normal' || code === 'ready') return null;

  // 动作归一：status.action 可为字符串（settings/retry/confirm/none）或 {label, cmd}
  var act = null;
  var actLabel = '';
  if (typeof st.action === 'string') {
    var as = st.action.toLowerCase();
    if (as === 'retry') act = 'retry';
    else if (as === 'settings' || as === 'choose' || as === 'select' || as === 'confirm'
      || as === 'opened_settings' || as === 'opensettings') act = 'settings';
    else if (as === 'panic') act = 'panic';
  } else if (st.action && typeof st.action === 'object') {
    actLabel = uiStr(st.action.label, '');
    var ac = String(st.action.cmd || '').toLowerCase();
    if (ac === 'retry') act = 'retry';
    else if (ac === 'settings' || ac === 'confirm' || ac === 'choose' || ac === 'select' || ac === 'opensettings') act = 'settings';
    else if (ac === 'panic') act = 'panic';
  }

  var msg = '';
  var label = '';
  var presetAct = null;
  var known = true;
  if (code === 'no_tracks' || code === 'no_track' || code === 'no_chart' || code === 'choose_tracks'
      || code === 'select_track' || code === 'initial' || code === 'setup') {
    msg = ''; label = '选择谱面轨'; presetAct = 'settings';
  } else if (code === 'no_targets' || code === 'targets_empty' || code === 'empty_chart'
      || code === 'chart_empty' || code === 'empty' || code === 'no_visible_targets') {
    msg = '谱面为空'; label = '选轨'; presetAct = 'settings';
  } else if (code === 'missing_left' || code === 'no_left' || code === 'missing_left_hand'
      || code === 'left_missing' || code === 'missing_left_targets') {
    msg = '缺少左手谱'; label = '选轨'; presetAct = 'settings';
  } else if (code === 'missing_right' || code === 'no_right' || code === 'missing_right_hand'
      || code === 'right_missing' || code === 'missing_right_targets') {
    msg = '缺少右手谱'; label = '选轨'; presetAct = 'settings';
  } else if (code === 'track_issue' || code === 'track_identity' || code === 'identity'
      || code === 'confirm_tracks' || code === 'tracks_pending' || code === 'pending_tracks'
      ) {
    msg = ''; label = '确认谱面轨'; presetAct = 'settings';
  } else if (code === 'playing_track_role') {
    msg = '弹奏轨不能作为谱面轨'; label = '选轨'; presetAct = 'settings';
  } else if (code === 'snapshot_error' || code === 'snapshot_suspended' || code === 'sync_error'
      || code === 'read_failed' || code === 'load_failed' || code === 'sync_paused'
      || code === 'transport_lost' || code.indexOf('snapshot') === 0 || code.indexOf('sync_') === 0) {
    msg = '同步暂停'; label = '重试'; presetAct = 'retry';
  } else {
    known = false;
  }

  var explicitNone = typeof st.action === 'string' && st.action.toLowerCase() === 'none';
  if (!known) {
    if (!st.text && !act) return null;
    return {
      message: st.text || '',
      button: (act && !explicitNone) ? { label: actLabel || (act === 'retry' ? '重试' : '选轨'), act: act } : null
    };
  }
  return {
    message: msg,
    button: explicitNone ? null : {
      label: actLabel || label,
      act: act || presetAct
    }
  };
}

function uiLayoutStatus(L, W, H, s) {
  var model = uiStatusModel(s);
  if (!model) return;
  L.statusView = model;
  var content = L.content;
  var kbH = vmKeyboardHeight(content.h);
  var wfH = Math.max(1, content.h - kbH);
  var cx = W / 2;
  var cy = content.y + wfH * 0.5;
  var cmds = L.overlayCmds;
  var welcome = s.status.code === 'no_tracks' && model.button && H >= 380 && W >= 340;
  if (welcome) {
    uiAddRound(cmds, cx - 158, cy - 90, 316, 174, C.topbar, 22);
    cmds.push({ t: 'icon', name: 'keys', x: cx, y: cy - 56, c: C.primary });
    textCenteredInto(cmds, '从编曲视图选择一条 MIDI 轨', cx, cy - 14, 14, C.btnText);
  }
  if (model.message) {
    textCenteredInto(cmds, model.message, cx, cy - 14, 16, C.text);
  }
  if (model.button && model.button.label) {
    var fs = 15;
    var bwid = Math.max(132, Math.ceil(uiTextW(model.button.label, fs)) + 44);
    var bh = 40;
    var bx = Math.round(cx - bwid / 2);
    var by = Math.round(welcome ? cy + 10 : model.message ? cy + 2 : cy - bh / 2);
    uiDrawButton(cmds, bx, by, bwid, bh, model.button.label, 'primary', fs);
    L.hits.push({
      x: bx, y: by, w: bwid, h: bh, action: 'statusBtn', a: model.button.act, label: model.button.label
    });
  }
}

function textCenteredInto(cmds, s, cx, baseline, size, c) {
  var w = uiTextW(s, size);
  uiAddText(cmds, s, cx - w / 2, baseline, size, c);
}

function uiLayoutRoute(L, W, H, s) {
  var cmds = L.overlayCmds;
  var state = s.route.state;
  var msg, btn = null;
  if (state === 'duplicate') {
    msg = s.route.message || '练琴已在其他设备运行';
  } else {
    msg = s.route.message || '练琴暂不可用';
    btn = { label: '重试', action: 'retry' };
  }
  textCenteredInto(cmds, msg, W / 2, H / 2 - 10, 16, C.text);
  if (btn) {
    var fs = 14;
    var bwid = Math.max(96, Math.ceil(uiTextW(btn.label, fs)) + 36);
    var bh = 36;
    var bx = Math.round(W / 2 - bwid / 2);
    var by = Math.round(H / 2 + 10);
    uiDrawButton(cmds, bx, by, bwid, bh, btn.label, 'primary', fs);
    L.hits.push({ x: bx, y: by, w: bwid, h: bh, action: 'retry', label: btn.label });
    L.routeView = { state: state, message: msg, button: { label: btn.label } };
  } else {
    L.routeView = { state: state, message: msg, button: null };
  }
}

// ---- 设置浮层（原位覆盖演奏区，顶栏与急停仍可点） ----

function uiDiagLines() {
  var raw = uiDiagData;
  var lines = [];
  if (raw === null || raw === undefined) return ['等待诊断数据…'];
  if (Array.isArray(raw)) {
    for (var i = 0; i < raw.length && i < UI_DIAG_MAX_LINES; i++) {
      var v = raw[i];
      lines.push(typeof v === 'string' ? v : uiJsonLine(v));
    }
    return lines.length ? lines : ['等待诊断数据…'];
  }
  if (typeof raw === 'string') return [raw];
  if (typeof raw === 'object') {
    if (Array.isArray(raw.lines)) {
      for (var j = 0; j < raw.lines.length && j < UI_DIAG_MAX_LINES; j++) {
        var lv = raw.lines[j];
        lines.push(typeof lv === 'string' ? lv : uiJsonLine(lv));
      }
      return lines.length ? lines : ['等待诊断数据…'];
    }
    if (raw.midiPath) {
      lines.push('现场 MIDI · ' + (raw.midiPath === 'direct' ? '直通' : '同音仲裁')
        + ' · 按下 ' + raw.liveOn + ' / 松开 ' + raw.liveOff);
      lines.push('画面 >25 ms ' + uiPerf.over25 + ' · >50 ms ' + uiPerf.slowIntervals + ' / ' + uiPerf.playFrames
        + ' · 最长 ' + Math.round(uiPerf.maxIntervalMs) + ' ms');
      if (raw.playingTicksOver25 !== undefined) {
        lines.push('播放心跳 >25 ms ' + raw.playingTicksOver25 + ' · 最长 ' + raw.longestPlayingGap
          + ' ms · 元数据峰值 ' + raw.metaMaxMs + ' ms');
      }
      lines.push('绘制峰值 ' + Math.round(uiPerf.maxPaintMs) + ' ms · 读谱峰值 ' + raw.maxScoreMs + ' ms');
      lines.push('调度中断 ' + raw.schedulerGaps + ' · 判定异常 ' + raw.feedbackErrors);
      if (raw.frameBuffer !== undefined) {
        lines.push('帧缓冲 ' + (raw.frameBuffer ? '开' : '回退') + ' · 循环窗口复用 ' + raw.loopWindowHits);
        lines.push('监听片段 ' + raw.watches + ' · 音符读取 ' + raw.hostNoteReads + ' · 宿主读取峰值 ' + raw.hostNoteMaxMs + ' ms');
      }
    }
    var keys = Object.keys(raw);
    for (var k = 0; k < keys.length && k < UI_DIAG_MAX_LINES; k++) {
      var val = raw[keys[k]];
      lines.push(keys[k] + ' ' + (typeof val === 'string' ? val : uiJsonLine(val)));
    }
    return lines.length ? lines : ['等待诊断数据…'];
  }
  return ['等待诊断数据…'];
}

function uiJsonLine(v) {
  try { return JSON.stringify(v); } catch (e) { return String(v); }
}

function uiLayoutSettings(L, W, H, s) {
  var content = L.content;
  var width = Math.min(640, W - 2 * UI_MARGIN);
  var tracks = uiCurrentTracks();
  var selectedTrack = null;
  if (settingsSelected) {
    for (var st = 0; st < tracks.length; st++) {
      if (tracks[st].key === settingsSelected) { selectedTrack = tracks[st]; break; }
    }
  }

  // ---- 第一遍：计算各行的相对位置与总高（不绘制） ----
  var rows = [];
  var yCur = 0;
  function row(r, h) { r.y = yCur; r.h = h; rows.push(r); yCur += h; }

  row({ type: 'section', text: '谱面轨' }, 28);
  var hiddenN = s.hiddenUnsplit;
  if (hiddenN !== null && hiddenN > 0) {
    row({ type: 'note', text: '单手已隐藏未分手 ' + hiddenN + ' 个目标' }, 22);
  }
  if (tracksData && tracksData.pendingCount > 0) {
    row({ type: 'note', text: '待确认 ' + tracksData.pendingCount + ' 条轨道身份' }, 22);
  }
  if (!tracksLoaded && tracks.length === 0) {
    row({ type: 'empty', text: '正在读取轨道…' }, 30);
  } else if (tracks.length === 0) {
    row({ type: 'empty', text: '未发现 MIDI 轨' }, 30);
  } else {
    for (var ti = 0; ti < tracks.length; ti++) {
      row({ type: 'track', track: tracks[ti] }, UI_TRACK_ROW_H);
    }
  }
  row({ type: 'gap' }, 10);
  row({ type: 'keyboard' }, 36);
  row({ type: 'display' }, 36);
  row({ type: 'preview' }, 36);
  row({ type: 'feedback' }, 36);
  row({ type: 'calibr' }, 38);
  row({ type: 'hint', text: '总是偏晚，调大校准值' }, 22);
  row({ type: 'hit' }, 38);
  row({ type: 'earlyLate' }, 38);
  row({ type: 'gap' }, 10);
  row({ type: 'diag' }, 36);
  if (diagOpen) {
    var dlines = uiDiagLines();
    for (var di = 0; di < dlines.length; di++) {
      row({ type: 'diagLine', text: dlines[di] }, 18);
    }
  }
  row({ type: 'gap' }, 14);

  var totalH = yCur;
  var detailH = selectedTrack ? 58 : 0;
  var height = Math.min(content.h - 16, 52 + detailH + totalH + 14);
  var overlay = { x: Math.floor((W - width) / 2), y: content.y + Math.floor((content.h - height) / 2), w: width, h: height };
  if (overlay.w < 220 || overlay.h < 140) return;
  var cmds = L.overlayCmds;
  uiAddRound(cmds, overlay.x, overlay.y, overlay.w, overlay.h, C.panel, 16);
  uiAddRect(cmds, overlay.x + 16, overlay.y + 48, overlay.w - 32, 1, C.border);

  // 标题与完成/取消（完成提交整组角色，取消保留原配置）
  uiAddText(cmds, '设置', overlay.x + 16, overlay.y + 29, 16, C.text);
  var hFont = 13, hBtnH = 30, hBtnY = overlay.y + 10;
  var doneW = Math.max(56, Math.ceil(uiTextW('完成', hFont)) + 26);
  var cancelW = Math.max(56, Math.ceil(uiTextW('取消', hFont)) + 26);
  var doneX = overlay.x + overlay.w - 14 - doneW;
  var cancelX = doneX - 8 - cancelW;
  uiDrawButton(cmds, cancelX, hBtnY, cancelW, hBtnH, '取消', 'plain', hFont);
  uiDrawButton(cmds, doneX, hBtnY, doneW, hBtnH, '完成', 'primary', hFont);
  L.hits.push({ x: cancelX, y: hBtnY, w: cancelW, h: hBtnH, action: 'cancelSettings', label: '取消' });
  L.hits.push({ x: doneX, y: hBtnY, w: doneW, h: hBtnH, action: 'applyRoles', label: '完成' });

  var bx = overlay.x + 14;
  var by0 = overlay.y + 52;
  var bw = overlay.w - 28;
  if (selectedTrack) {
    uiAddRect(cmds, bx, by0, bw, 54, uiWithAlpha(C.selectedBg, 0.55));
    uiAddStroke(cmds, bx + 0.5, by0 + 0.5, bw - 1, 53, C.btnOnBorder, 1);
    var detail = selectedTrack.name + '　轨序 ' + (selectedTrack.index + 1);
    var dLines = uiWrapLines(detail, 12, bw - 16, 3);
    for (var dl = 0; dl < dLines.length; dl++) {
      uiAddText(cmds, dLines[dl], bx + 8, by0 + 17 + dl * 16, 12, C.text);
    }
  }
  var vx = bx;
  var vy = by0 + detailH;
  var vw = bw;
  var vh = overlay.h - (52 + detailH) - 14;
  if (vh < 40) vh = 40;

  settingsScrollMax = Math.max(0, totalH - vh);
  if (settingsScrollMax > 0) vw -= 40;
  var optionsX = vx + vw - 204;
  var scroll = uiClamp(settingsScroll, 0, settingsScrollMax);
  if (scroll !== settingsScroll) settingsScroll = scroll;

  L.settings = {
    overlay: overlay, body: { x: vx, y: vy, w: vw, h: vh }, totalH: totalH,
    scrollMax: settingsScrollMax, scroll: scroll, draftRev: uiDraftRev, tracksRev: uiTracksRev
  };

  // ---- 第二遍：只绘制完整落在视口内的行；热区同样只加可见行 ----
  function chip(cmds2, x, y, w, label, active, enabled, action, a, b, labelForHit) {
    var kind = !enabled ? 'disabled' : (active ? 'on' : 'plain');
    uiDrawButton(cmds2, x, y, w, UI_CHIP_H, label, kind, 12);
    if (enabled) {
      L.hits.push({ x: x, y: y, w: w, h: UI_CHIP_H, action: action, a: a, b: b, label: labelForHit || label });
    }
  }

  for (var r = 0; r < rows.length; r++) {
    var rw = rows[r];
    var sy = vy + rw.y - scroll;
    if (sy < vy - 0.01 || sy + rw.h > vy + vh + 0.01) continue; // 只画完整可见行，避免越界
    if (rw.type === 'section') {
      uiAddText(cmds, rw.text, vx, sy + 19, 13, C.text);
    } else if (rw.type === 'note') {
      uiAddText(cmds, rw.text, vx, sy + 15, 11, C.muted);
    } else if (rw.type === 'empty') {
      uiAddText(cmds, rw.text, vx, sy + 19, 12, C.muted);
    } else if (rw.type === 'gap' && r < rows.length - 1) {
      uiAddRect(cmds, vx, sy + 4, vw, 1, C.border);
    } else if (rw.type === 'track') {
      var tr = rw.track;
      var roleValues = ['none', 'left', 'right', 'unsplit'];
      var roleLabels = ['不参与', '左手', '右手', '未分手'];
      var chipWs = [];
      var chipsW = 0;
      for (var c0 = 0; c0 < roleLabels.length; c0++) {
        var cw = Math.max(44, Math.ceil(uiTextW(roleLabels[c0], 12)) + 16);
        chipWs.push(cw);
        chipsW += cw + (c0 > 0 ? 4 : 0);
      }
      var tag = tr.isPlayingTrack ? '弹奏轨' : (tr.missing ? '缺失' : (tr.pending ? '待确认' : ''));
      var tagW = tag ? Math.ceil(uiTextW(tag, 11)) + 12 : 0;
      var nameCellW = Math.max(60, vw - chipsW - 8 - (tagW > 0 ? tagW + 6 : 0));
      var clicked = settingsSelected === tr.key;
      if (clicked) uiAddRect(cmds, vx, sy + 1, nameCellW, 36, uiWithAlpha(C.selectedBg, 0.65));
      var idxText = '轨' + (tr.index + 1);
      var idxW = Math.ceil(uiTextW(idxText, 11)) + 6;
      uiAddText(cmds, idxText, vx + 4, sy + 24, 11, C.muted);
      var nameSpace = nameCellW - idxW - 8;
      var nameText = uiFitText(tr.name, 13, nameSpace);
      uiAddText(cmds, nameText, vx + 4 + idxW, sy + 24, 13, tr.missing ? C.dim : C.text);
      L.hits.push({
        x: vx, y: sy + 3, w: nameCellW, h: 32, action: 'trackSelect', a: tr.key, label: '查看全名'
      });
      var chipsX = vx + vw - chipsW;
      if (tagW > 0) {
        var tagColor = tr.isPlayingTrack ? C.early : C.warn;
        uiAddText(cmds, tag, vx + vw - uiTextW(tag, 11) - (tr.isPlayingTrack || tr.missing ? 8 : chipsW + 6), sy + 23, 11, tagColor);
      }
      if (tr.isPlayingTrack || tr.missing) continue;
      var draftRole = Object.prototype.hasOwnProperty.call(settingsDraft, tr.key) ? settingsDraft[tr.key] : uiTrackBaseRole(tr);
      var cx0 = chipsX;
      for (var c1 = 0; c1 < roleValues.length; c1++) {
        chip(cmds, cx0, sy + 5, chipWs[c1], roleLabels[c1], draftRole === roleValues[c1], true,
          'roleSelect', tr.key, roleValues[c1], roleLabels[c1]);
        cx0 += chipWs[c1] + 4;
      }
    } else if (rw.type === 'keyboard') {
      var range = vmKeyboardRange(s.keyboardSize);
      uiAddText(cmds, '键盘', vx, sy + 23, 13, C.muted);
      uiAddText(cmds, vmNoteName(range.lowKey) + ' – ' + vmNoteName(range.highKey), vx + 48, sy + 23, 12, C.muted);
      var sizes = [49, 61, 88];
      for (var n = 0; n < sizes.length; n++) {
        chip(cmds, optionsX + n * 68, sy + 4, 64, sizes[n] + ' 键', s.keyboardSize === sizes[n],
          true, 'set', 'keyboardSize', sizes[n]);
      }
    } else if (rw.type === 'display') {
      uiAddText(cmds, '显示', vx, sy + 23, 13, C.muted);
      var dx = optionsX;
      chip(cmds, dx, sy + 4, 64, '左右手', s.displayMode === 'hands', true, 'set', 'displayMode', 'hands');
      chip(cmds, dx + 68, sy + 4, 56, '音名', s.displayMode === 'notes', true, 'set', 'displayMode', 'notes');
    } else if (rw.type === 'preview') {
      uiAddText(cmds, '预览', vx, sy + 23, 13, C.muted);
      var pxs = [4, 8, 16];
      var px = optionsX;
      for (var p0 = 0; p0 < pxs.length; p0++) {
        chip(cmds, px, sy + 4, 56, pxs[p0] + ' 拍', s.previewBeats === pxs[p0], true, 'set', 'previewBeats', pxs[p0]);
        px += 60;
      }
    } else if (rw.type === 'feedback') {
      uiAddText(cmds, '反馈', vx, sy + 23, 13, C.muted);
      chip(cmds, optionsX, sy + 4, 52, '开', s.feedbackOn, true, 'set', 'feedbackOn', 1);
      chip(cmds, optionsX + 56, sy + 4, 52, '关', !s.feedbackOn, true, 'set', 'feedbackOn', 0);
    } else if (rw.type === 'calibr' || rw.type === 'hit' || rw.type === 'earlyLate') {
      var label2 = rw.type === 'calibr' ? '校准' : (rw.type === 'hit' ? '命中' : '早晚');
      var cur = rw.type === 'calibr' ? s.calibrationMs : (rw.type === 'hit' ? s.hitMs : s.earlyLateMs);
      var step = rw.type === 'calibr' ? 10 : (rw.type === 'hit' ? 5 : 10);
      var lo = rw.type === 'calibr' ? -200 : 0;
      var hi = rw.type === 'calibr' ? 200 : (rw.type === 'hit' ? Math.min(200, s.earlyLateMs) : 400);
      var key2 = rw.type === 'calibr' ? 'calibrationMs' : (rw.type === 'hit' ? 'hitMs' : 'earlyLateMs');
      var minus = uiClamp(cur - step, lo, hi);
      var plus = uiClamp(cur + step, lo, hi);
      if (rw.type === 'earlyLate' && minus < s.hitMs) minus = s.hitMs;
      if (rw.type === 'hit' && plus > s.earlyLateMs) plus = s.earlyLateMs;
      if (plus < cur) plus = cur;
      if (minus > cur) minus = cur;
      uiAddText(cmds, label2, vx, sy + 24, 13, C.muted);
      var bx0 = optionsX, by0c = sy + 5, bs = 28;
      var minusEnabled = minus !== cur;
      var plusEnabled = plus !== cur;
      uiDrawButton(cmds, bx0, by0c, bs, bs, '−', minusEnabled ? 'normal' : 'disabled', 14);
      if (minusEnabled) L.hits.push({ x: bx0, y: by0c, w: bs, h: bs, action: 'set', a: key2, b: minus, label: label2 + '减少' });
      var valText;
      if (rw.type === 'calibr') valText = (cur > 0 ? '+' : '') + cur + ' ms';
      else valText = '±' + cur + ' ms';
      var valW = 92;
      var valX = bx0 + bs + 6;
      uiAddText(cmds, valText, valX + (valW - uiTextW(valText, 12)) / 2, sy + 24, 12, C.text);
      var plusX = valX + valW + 2;
      uiDrawButton(cmds, plusX, by0c, bs, bs, '+', plusEnabled ? 'normal' : 'disabled', 14);
      if (plusEnabled) L.hits.push({ x: plusX, y: by0c, w: bs, h: bs, action: 'set', a: key2, b: plus, label: label2 + '增加' });
    } else if (rw.type === 'hint') {
      uiAddText(cmds, rw.text, optionsX, sy + 15, 11, C.muted);
    } else if (rw.type === 'diag') {
      uiAddText(cmds, '诊断', vx, sy + 23, 13, C.muted);
      var dLabel = diagOpen ? '收起' : '展开';
      chip(cmds, optionsX, sy + 4, 64, dLabel, diagOpen, true, 'diagToggle', '', '', dLabel);
    } else if (rw.type === 'diagLine') {
      var lineText = uiFitText(rw.text, 11, vw - 4);
      if (lineText) uiAddText(cmds, lineText, vx, sy + 14, 11, C.muted);
    }
  }

  // 滚动按钮固定在右侧列（与内容区不重叠）
  if (settingsScrollMax <= 0) return;
  var sx = bx + vw + 6;
  var upY = by0 + 2;
  var downY = upY + 34;
  var canUp = scroll > 0.5;
  var canDown = scroll < settingsScrollMax - 0.5;
  uiDrawButton(cmds, sx, upY, 28, 28, '▲', canUp ? 'normal' : 'disabled', 11);
  if (canUp) L.hits.push({ x: sx, y: upY, w: 28, h: 28, action: 'scroll', a: -UI_SCROLL_STEP, label: '向上' });
  uiDrawButton(cmds, sx, downY, 28, 28, '▼', canDown ? 'normal' : 'disabled', 11);
  if (canDown) L.hits.push({ x: sx, y: downY, w: 28, h: 28, action: 'scroll', a: UI_SCROLL_STEP, label: '向下' });
  // 滚动条轨道
  var trackTop = downY + 38;
  var trackH = Math.max(0, overlay.y + overlay.h - 14 - trackTop);
  if (trackH > 24) {
    uiAddRect(cmds, sx + 12, trackTop, 4, trackH, uiWithAlpha(C.btnBorder, 0.5));
    if (settingsScrollMax > 0) {
      var thumbH = Math.max(20, trackH * vh / totalH);
      var thumbY = trackTop + (trackH - thumbH) * (scroll / settingsScrollMax);
      uiAddRect(cmds, sx + 12, thumbY, 4, thumbH, C.btnOnBorder);
    }
  }
}

// 布局签名：尺寸、局部 UI 状态或影响控件的快照字段变化时重建；拍位/音符不触发重建。
function uiLayoutSig(W, H) {
  var s = snap;
  if (!s) return W + 'x' + H + '|nosnap|' + uiLocalRev;
  var st = s.status;
  var act = st.action && typeof st.action === 'object'
    ? (st.action.label || '') + ':' + (st.action.cmd || '')
    : String(st.action || '');
  return [
    W, H, uiLocalRev,
    s.handMode, s.demoOn ? 1 : 0, s.accompanyOn ? 1 : 0, s.previewBeats, s.keyboardSize, s.displayMode,
    s.feedbackOn ? 1 : 0, s.playingTrackName, s.hitMs, s.earlyLateMs, s.calibrationMs,
    s.hiddenUnsplit === null ? '-' : s.hiddenUnsplit,
    s.route.state, s.route.message, st.code, st.text, act,
    settingsOpen ? 1 : 0, settingsSelected, diagOpen ? 1 : 0, uiDiagRev,
    uiTracksRev, uiDraftRev, settingsScroll
  ].join('|');
}

function uiBuildLayout(W, H) {
  var L = {
    W: W, H: H, sig: '', topH: UI_TOP_H,
    content: { x: 0, y: UI_TOP_H, w: W, h: Math.max(0, H - UI_TOP_H) },
    topCmds: [], overlayCmds: [], hits: [],
    topbarButtons: [], statusView: null, routeView: null, settings: null
  };
  var s = snap;
  if (!s) return L;
  if (W < 120 || H < 120) return L;
  if (s.route.state === 'duplicate' || s.route.state === 'unavailable') {
    uiLayoutRoute(L, W, H, s);
    return L;
  }
  uiLayoutTopbar(L, W, s);
  if (settingsOpen) uiLayoutSettings(L, W, H, s);
  else uiLayoutStatus(L, W, H, s);
  return L;
}

function uiEnsureLayout(W, H) {
  var sig = uiLayoutSig(W, H);
  if (uiLayout && uiLayout.W === W && uiLayout.H === H && uiLayout.sig === sig) {
    hitRegions = uiLayout.hits;
    return uiLayout;
  }
  var L = uiBuildLayout(W, H);
  L.sig = uiLayoutSig(W, H);
  uiLayout = L;
  hitRegions = L.hits;
  return L;
}

function uiInvalidateLayout() {
  uiLayout = null;
  hitRegions = [];
}

// ---------------------------------------------------------------- 演奏区绘制（动态）

function drawKeyFrames(key, roles, inset, lw) {
  var n = roles.length;
  if (!n) return;
  var x0 = key.x + inset;
  var y0 = key.y + inset;
  var x1 = key.x + key.w - inset;
  var y1 = key.y + key.h - inset;
  var w = x1 - x0;
  var h = y1 - y0;
  if (!(w > 0) || !(h > 0)) return;
  var segW = w / n;
  for (var i = 0; i < n; i++) {
    var col = uiRoleColor(roles[i]);
    var sx0 = x0 + segW * i;
    var sx1 = sx0 + segW;
    if (i === 0) fillRect(x0, y0, lw, h, col);
    if (i === n - 1) fillRect(x1 - lw, y0, lw, h, col);
    fillRect(sx0, y0, sx1 - sx0, lw, col);
    fillRect(sx0, y1 - lw, sx1 - sx0, lw, col);
  }
}

/*
 * 白键目标框：画在白键填充/描边之后、黑键填充之前，并且几何上避开相邻黑键矩形，
 * 所以白键框（分段描边条）既不会压住黑键，也不与任何黑键矩形相交。
 * 顶边只铺在左右黑键之间；竖边在有相邻黑键时从黑键下沿开始；底边保持完整分段。
 */
function drawWhiteKeyFrames(key, roles, keyboard, inset, lw) {
  var n = roles.length;
  if (!n) return;
  var blackH = keyboard.blackKeys.length ? keyboard.blackKeys[0].h : key.h * 0.62;
  var x0 = key.x + inset;
  var y0 = key.y + inset;
  var x1 = key.x + key.w - inset;
  var y1 = key.y + key.h - inset;
  if (!(x1 > x0) || !(y1 > y0)) return;
  var left = keyboard.keysByPitch[key.pitch - 1];
  var right = keyboard.keysByPitch[key.pitch + 1];
  var leftBlack = left && left.black ? left : null;
  var rightBlack = right && right.black ? right : null;
  var segW = (x1 - x0) / n;
  var i, col, sx0, sx1;

  // 顶边：只画在相邻黑键之间
  var topX0 = leftBlack ? Math.max(x0, leftBlack.x + leftBlack.w) : x0;
  var topX1 = rightBlack ? Math.min(x1, rightBlack.x) : x1;
  if (topX1 > topX0) {
    for (i = 0; i < n; i++) {
      col = uiRoleColor(roles[i]);
      sx0 = Math.max(x0 + segW * i, topX0);
      sx1 = Math.min(x0 + segW * (i + 1), topX1);
      if (sx1 > sx0) fillRect(sx0, y0, sx1 - sx0, lw, col);
    }
  }
  // 左右竖边：有相邻黑键时从黑键下沿开始
  var sideY = key.y + blackH;
  var leftTop = leftBlack ? sideY : y0;
  var rightTop = rightBlack ? sideY : y0;
  if (leftTop < y1) fillRect(x0, leftTop, lw, y1 - leftTop, uiRoleColor(roles[0]));
  if (rightTop < y1) fillRect(x1 - lw, rightTop, lw, y1 - rightTop, uiRoleColor(roles[n - 1]));
  // 底边：按角色分段
  for (i = 0; i < n; i++) {
    col = uiRoleColor(roles[i]);
    sx0 = x0 + segW * i;
    sx1 = sx0 + segW;
    fillRect(sx0, y1 - lw, sx1 - sx0, lw, col);
  }
}

// 仅合并同一图层、不相交的矩形。旧绘图上下文缺少路径操作时逐个填充。
function uiFillSeries(items, color, project) {
  var batched = typeof mgraphics.new_path === 'function';
  var count = 0;
  if (batched) mgraphics.new_path();
  function add(x, y, w, h) {
    if (!(w > 0 && h > 0)) return;
    if (batched) { mgraphics.rectangle(x, y, w, h); count++; }
    else fillRect(x, y, w, h, color);
  }
  for (var i = 0; i < items.length; i++) project(items[i], add);
  if (count) {
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    mgraphics.fill();
  }
}

// 密集音块按角色与预览明度合并填充，矩形渐变按条带分层。
// 同音和相邻黑白键可能交叠。相交音块依次放到更高图层，后续无交叠
// 的音块则可复用前面的图层。每层只合并互不遮挡的矩形。
function uiDrawBatchedBlocks(blocks, dl) {
  if (blocks.length < 32 || typeof mgraphics.new_path !== 'function') return false;
  if (dl < 1 && uiCanNativeGradient()) return false;
  var layers = [];
  var columns = [];
  function drawLayer(groups) {
    for (var key in groups) {
      var list = groups[key];
      var base = uiRoleColor(list[0].role);
      var preview = list[0].isPreviewCopy;
      var alpha = preview ? 0.42 : 0.95;
      var shaded = [];
      uiFillSeries(list, uiWithAlpha(base, alpha), function (b, add) {
        if (dl < 1 && b.futureH >= 5 && b.w >= 8) shaded.push(b);
        else add(b.x, b.futureY, b.w, b.futureH);
      });
      if (shaded.length) {
        var top = uiWithAlpha(uiLighten(base, 0.16), alpha);
        var bottom = uiWithAlpha(uiMix(base, [0, 0, 0, 1], 0.06), alpha);
        uiFillSeries(shaded, top, function (b, add) { add(b.x + 1, b.futureY, b.w - 2, 1); });
        uiFillSeries(shaded, bottom, function (b, add) { add(b.x + 1, b.futureY + b.futureH - 1, b.w - 2, 1); });
        for (var band = 0; band < 4; band++) {
          uiFillSeries(shaded, uiMix(top, bottom, (band + 0.5) / 4), function (b, add) {
            var step = (b.futureH - 2) / 4;
            add(b.x, b.futureY + 1 + step * band, b.w, step + 0.5);
          });
        }
      }
      uiFillSeries(list, uiWithAlpha(base, preview ? 0.30 : 0.58), function (b, add) {
        add(b.x, b.passedY, b.w, b.passedH);
      });
      uiFillSeries(list, uiWithAlpha(uiLighten(base, 0.35), 0.95), function (b, add) {
        if (b.sideTick) add(b.sideTick === 'left' ? b.x : b.x + b.w - 2, b.y, 2, b.h);
      });
    }
  }
  for (var j = 0; j < blocks.length; j++) {
    var b = blocks[j];
    var p = b.pitch;
    var bottom = b.y + b.h;
    if (j && bottom > blocks[j - 1].y + blocks[j - 1].h + 1e-6) return false;
    var depth = 0;
    for (var q = p - 1; q <= p + 1; q++) {
      var prev = columns[q];
      if (prev && bottom > prev.top && b.x < prev.right && b.x + b.w > prev.left) {
        depth = Math.max(depth, prev.depth + 1);
      }
    }
    // 保留较早长音的上沿。非时序输入或极密集重叠回退逐块绘制。
    if (depth > 16) return false;
    var same = columns[p];
    columns[p] = { top: same ? Math.min(same.top, b.y) : b.y, depth: depth, left: b.x, right: b.x + b.w };
    if (!layers[depth]) layers[depth] = {};
    var groups = layers[depth];
    var k = b.role + (b.isPreviewCopy ? 'Copy' : '');
    if (!groups[k]) groups[k] = [];
    groups[k].push(b);
  }
  for (var i = 0; i < layers.length; i++) drawLayer(layers[i]);
  return true;
}

// 循环很短时，整个预览区可能有多条折返线。每条线一次描边，避免逐段填充。
function uiLoopDashes(x, y, width, color) {
  if (typeof mgraphics.set_dash === 'function' && uiHasPath()) {
    try {
      mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
      mgraphics.set_line_width(1.5);
      mgraphics.set_dash(6, 5);
      mgraphics.move_to(x, y);
      mgraphics.line_to(x + width, y);
      mgraphics.stroke();
      return;
    } finally {
      mgraphics.set_dash();
    }
  }
  if (typeof mgraphics.new_path === 'function') {
    mgraphics.new_path();
    for (var dx = x; dx < x + width; dx += 11) mgraphics.rectangle(dx, y - 0.75, 6, 1.5);
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    mgraphics.fill();
    return;
  }
  for (var xi = x; xi < x + width; xi += 11) fillRect(xi, y - 0.75, 6, 1.5, color);
}

function drawPractice(view, s, fb, display) {
  var b = view.bounds;
  var x = b.x, y = b.y, w = b.width, h = b.height;
  var judgementY = view.judgementY;
  var keyboardY = view.keyboardY;
  var dl = uiDegradeLevel;

  fillRect(x, y, w, h, C.waterfall);
  fillRect(x, judgementY, w, keyboardY - judgementY, C.passed);
  // 黑键对应列略暗（竖向暗带，压在最底层背景之上、网格/音块之下）
  var kbCols = view.keyboard;
  if (dl < 1) {
    uiFillSeries(kbCols.blackKeys, [0, 0, 0, 0.13], function (key, add) {
      add(key.x, y, key.w, keyboardY - y);
    });
  }

  // 1) 网格：竖向（键列/八度）与横向（拍线/小节线）、小节号
  var verts = view.verticals;
  uiFillSeries(verts, uiWithAlpha(C.bar, 0.62), function (v, add) {
    if (v.octave && v.x >= x - 0.5 && v.x <= x + w + 0.5) add(v.x, y, 1, keyboardY - y);
  });
  uiFillSeries(verts, uiWithAlpha(C.beat, 0.46), function (v, add) {
    if (!v.octave && v.x >= x - 0.5 && v.x <= x + w + 0.5) add(v.x, y, 1, keyboardY - y);
  });
  var beats = view.beats;
  for (var bi = 0; bi < beats.length; bi++) {
    var bt = beats[bi];
    if (bt.isBar) {
      fillRect(x, Math.round(bt.y) - 1, w, 2, uiWithAlpha(C.bar, 0.58));
    } else {
      fillRect(x, Math.round(bt.y), w, 1, uiWithAlpha(C.beat, 0.9));
    }
  }
  var labels = view.barLabels;
  for (var li = 0; li < labels.length; li++) {
    var bl = labels[li];
    if (bl.y < y + 12) continue;
    textAt(bl.text, x + 5, bl.y - 4, 10, C.muted);
  }

  // 2) 循环折返：紫色虚线；后续轮次降低明度；只给最近折返点铺一次字
  var markers = view.loopMarkers;
  for (var mi = 0; mi < markers.length; mi++) {
    var mk = markers[mi];
    var my = Math.round(mk.y);
    var dashCol = uiWithAlpha(C.loop, mk.dim ? 0.42 : 0.9);
    if (dl >= 1) {
      fillRect(x, my - 0.5, w, 1, dashCol);
    } else {
      uiLoopDashes(x, my, w, dashCol);
    }
    if (mk.showLabel) textRight('循环', x + w - 8, my - 4, 10, uiWithAlpha(C.loop, 0.92));
  }

  // 3) 音块：未来部分渐变、经过部分变暗；过去音无标签
  var blocks = view.blocks;
  var individual = uiDrawBatchedBlocks(blocks, dl) ? 0 : blocks.length;
  for (var k = 0; k < individual; k++) {
    var blk = blocks[k];
    var base = uiRoleColor(blk.role);
    var alpha = blk.isPreviewCopy ? 0.42 : 0.95;
    if (blk.futureH > 0) {
      if (dl >= 1 || blk.futureH < 5 || blk.w < 8) {
        fillRect(blk.x, blk.futureY, blk.w, blk.futureH, uiWithAlpha(base, alpha));
      } else {
        var topC = uiWithAlpha(uiLighten(base, 0.16), alpha);
        var botC = uiWithAlpha(uiMix(base, [0, 0, 0, 1], 0.06), alpha);
        fillRect(blk.x + 1, blk.futureY, blk.w - 2, 1, topC);
        fillRect(blk.x + 1, blk.futureY + blk.futureH - 1, blk.w - 2, 1, botC);
        uiFillGradientV(blk.x, blk.futureY + 1, blk.w, blk.futureH - 2, topC, botC, 4);
      }
    }
    if (blk.passedH > 0) {
      fillRect(blk.x, blk.passedY, blk.w, blk.passedH, uiWithAlpha(base, blk.isPreviewCopy ? 0.30 : 0.58));
    }
    // 手部刻线（左右侧短刻线；短音/音名模式下仍保留）
    if (blk.sideTick === 'left') {
      fillRect(blk.x, blk.y, 2, blk.h, uiWithAlpha(uiLighten(base, 0.35), 0.95));
    } else if (blk.sideTick === 'right') {
      fillRect(blk.x + blk.w - 2, blk.y, 2, blk.h, uiWithAlpha(uiLighten(base, 0.35), 0.95));
    }
  }

  // 4) 经过区阴影（压在音块之上，向键面渐隐）
  if (keyboardY - judgementY > 1) {
    if (dl >= 1) {
      fillRect(x, judgementY, w, keyboardY - judgementY, uiWithAlpha(C.passed, 0.38));
    } else {
      uiFillGradientV(x, judgementY, w, keyboardY - judgementY,
        uiWithAlpha(C.passed, 0.0), uiWithAlpha(C.passed, 0.72), 8);
    }
  }

  // 5) 判定线：1.5–2px 薄荷实线 + 上沿轻微泛光
  if (dl < 1) {
    for (var gi = 4; gi >= 1; gi--) {
      fillRect(x, judgementY - 1 - gi * 2, w, 2, uiWithAlpha(C.hit, 0.035 + (4 - gi) * 0.018));
    }
  }
  fillRect(x, judgementY - 1, w, 2, C.hit);

  // 6) 键盘：白键填充/描边 → 白键目标框 → 黑键填充/描边 → 黑键目标框 → 键名标签
  //    白键目标框必须在黑键填充之前画，且几何避让相邻黑键（见 drawWhiteKeyFrames）。
  var kb = view.keyboard;
  var ki;
  function keyFills(keys, base) {
    uiFillSeries(keys, base, function (key, add) {
      if (!view.liveSet[key.pitch]) add(key.x, key.y, key.w, key.h);
    });
    uiFillSeries(keys, C.live, function (key, add) {
      if (view.liveSet[key.pitch]) add(key.x, key.y, key.w, key.h);
    });
  }
  keyFills(kb.whiteKeys, C.whiteKey);
  uiFillSeries(kb.whiteKeys, C.whiteStroke, function (key, add) { add(key.x, key.y, 1, key.h); });
  if (dl < 1) {
    uiFillSeries(kb.whiteKeys, uiWithAlpha(C.blackKey, 0.18), function (key, add) {
      add(key.x + 1, key.y + key.h - 4, key.w - 1, 4);
    });
  }
  for (ki = 0; ki < kb.whiteKeys.length; ki++) {
    var wkFrame = kb.whiteKeys[ki];
    var wr = view.targetRoles[wkFrame.pitch];
    if (wr && wr.length) drawWhiteKeyFrames(wkFrame, wr, kb, 2, 2.5);
  }
  keyFills(kb.blackKeys, C.blackKey);
  for (ki = 0; ki < kb.blackKeys.length; ki++) {
    var bk2 = kb.blackKeys[ki];
    uiRoundFill(bk2.x + 2, bk2.y, bk2.w - 4, bk2.h - 5,
      view.liveSet[bk2.pitch] ? C.live : C.dark, 3);
    fillRect(bk2.x + 3, bk2.y + bk2.h - 5, bk2.w - 6, 1, C.blackStroke);
  }
  for (ki = 0; ki < kb.blackKeys.length; ki++) {
    var bk4 = kb.blackKeys[ki];
    var br = view.targetRoles[bk4.pitch];
    if (br && br.length) drawKeyFrames(bk4, br, 1.5, 2);
  }
  for (ki = 0; ki < kb.whiteKeys.length; ki++) {
    var wk3 = kb.whiteKeys[ki];
    if (ki === 0 || wk3.pitch % 12 === 0) {
      var keyFont = uiClamp(Math.floor(kb.unit * 0.8), 8, 12);
      var edge = uiTextW(wk3.name, keyFont) / 2 + 1;
      var keyX = uiClamp(wk3.centerX, kb.x + edge, kb.x + kb.width - edge);
      textCentered(wk3.name, keyX, wk3.y + wk3.h - Math.min(7, wk3.h * 0.12), keyFont, C.keyLabel);
    }
  }

  // 7) 持续重合：白边、剩余时值扫光、键面到判定线的窄光束；余光 520ms 渐隐
  for (var hk = 0; hk < blocks.length; hk++) {
    var hb = blocks[hk];
    if (hb.sustain && hb.futureH > 2) {
      if (dl >= 1) {
        fillRect(hb.x + 1, hb.futureY + 1, hb.w - 2, hb.futureH - 2, [1, 1, 1, 0.10]);
      } else {
        uiFillGradientV(hb.x + 1, hb.futureY + 1, hb.w - 2, hb.futureH - 2,
          [1, 1, 1, 0.24], [1, 1, 1, 0.03], 4);
      }
      strokeRect(hb.x + 0.75, hb.futureY + 0.75, hb.w - 1.5, hb.futureH - 1.5, [1, 1, 1, 0.94], 1.5);
    }
    if (hb.trailAlpha > 0) {
      var rc = uiRoleColor(hb.role);
      if (dl >= 1) {
        fillRect(hb.x, hb.y, hb.w, hb.h, uiWithAlpha(rc, 0.18 * hb.trailAlpha));
      } else {
        uiFillGradientV(hb.x, hb.y, hb.w, hb.h,
          uiWithAlpha(rc, 0.34 * hb.trailAlpha), uiWithAlpha(rc, 0.06 * hb.trailAlpha), 4);
      }
      strokeRect(hb.x + 0.5, hb.y + 0.5, hb.w - 1, Math.max(0.5, hb.h - 1),
        uiWithAlpha(uiLighten(rc, 0.5), 0.75 * hb.trailAlpha), 1.5);
    }
  }
  var beams = view.sustainBeams;
  for (var sbi = 0; sbi < beams.length; sbi++) {
    var sb = beams[sbi];
    var beamCol = uiRoleColor(sb.role);
    fillRect(sb.x - sb.width / 2, sb.top, sb.width, sb.bottom - sb.top, uiWithAlpha(uiLighten(beamCol, 0.35), 0.58));
    fillRect(sb.x - 0.5, sb.top, 1, sb.bottom - sb.top, [1, 1, 1, 0.86]);
    uiDisc(sb.x, sb.top, 5.5, uiWithAlpha(beamCol, 0.38));
  }
  var tbeams = view.trailBeams;
  for (var tbi = 0; tbi < tbeams.length; tbi++) {
    var tb = tbeams[tbi];
    var tbCol = uiRoleColor(tb.role);
    fillRect(tb.x - tb.width / 2, tb.top, tb.width, tb.bottom - tb.top, uiWithAlpha(tbCol, 0.34 * tb.alpha));
    fillRect(tb.x - 0.5, tb.top, 1, tb.bottom - tb.top, uiWithAlpha([1, 1, 1], 0.45 * tb.alpha));
    uiDisc(tb.x, tb.top, 4 + 2 * (1 - tb.alpha), uiWithAlpha(tbCol, 0.32 * tb.alpha));
  }

  // 8) 逐键反馈：起音符号与扩散环
  if (fb && fb.symbols && fb.symbols.length) {
    for (var fi = 0; fi < fb.symbols.length; fi++) {
      var sym = fb.symbols[fi];
      var fkey = kb.keysByPitch[sym.pitch];
      if (!fkey) continue;
      var cx = fkey.centerX;
      var cy = fkey.y + fkey.h * 0.52;
      var op = sym.opacity;
      var kind = sym.kind;
      var col = kind === 'hit' ? C.hit : (kind === 'early' ? C.early : C.late);
      // 深色衬底
      if (dl >= 2) fillRect(cx - 9, cy - 9, 18, 18, [0.04, 0.06, 0.08, 0.72 * op]);
      else uiDisc(cx, cy, 10.5, [0.04, 0.06, 0.08, 0.72 * op]);
      if (kind === 'hit') {
        uiDiamond(cx, cy, 5.5, uiWithAlpha(col, op));
        uiDiamond(cx, cy, 2, [1, 1, 1, 0.88 * op]);
      } else if (kind === 'early') {
        uiChevron(cx, cy - 5.5, 12, 5, true, uiWithAlpha(col, op), 2.2);
        uiChevron(cx, cy + 1.5, 12, 5, true, uiWithAlpha(col, op), 2.2);
      } else {
        uiChevron(cx, cy + 5.5, 12, 5, false, uiWithAlpha(col, op), 2.2);
        uiChevron(cx, cy - 1.5, 12, 5, false, uiWithAlpha(col, op), 2.2);
      }
      if (sym.flash > 0 && dl < 2) {
        uiDisc(cx, judgementY, kind === 'hit' ? 7 : 4.5, uiWithAlpha(col, 0.58 * sym.flash));
        uiDiamond(cx, judgementY, kind === 'hit' ? 3 : 2, [1, 1, 1, 0.82 * sym.flash]);
      }
      if (sym.ring && dl < 2) {
        uiRing(cx, judgementY, sym.ring.radius, 2, uiWithAlpha(C.hit, sym.ring.alpha));
      }
    }
  }

  // 8.5) 越界提示：只在两端显示方向、最近越界音名和额外数量，避开判定线符号区
  drawOutOfRangeHints(view);

  // 9) 音块标签（最后画）
  for (var lbi = 0; lbi < blocks.length; lbi++) {
    var lb = blocks[lbi];
    if (!lb.labelVisible) continue;
    // 深色文字压在蓝/橙/灰角色色上，保证正文对比度 ≥ 4.5:1。
    var la = lb.isPreviewCopy ? 0.82 : 1;
    textCentered(lb.label, lb.labelX, lb.labelY, 10, uiWithAlpha(C.dark, la));
  }
}

function drawOutOfRangeHints(view) {
  var below = view.outOfRangeBelow && view.outOfRangeBelow.length ? view.outOfRangeBelow[0] : null;
  var above = view.outOfRangeAbove && view.outOfRangeAbove.length ? view.outOfRangeAbove[0] : null;
  if (!below && !above) return;
  var b = view.bounds;
  var baseline = Math.max(b.y + 16, view.judgementY - 20);
  var size = 11;
  if (below) {
    var t1 = '↓ ' + below.name + ' 低于 ' + vmNoteName(view.keyboard.lowKey) + (below.extra > 0 ? ' +' + below.extra : '');
    var w1 = uiTextW(t1, size) + 12;
    fillRect(b.x + 6, baseline - 12, w1, 16, uiWithAlpha(C.bg, 0.78));
    textAt(t1, b.x + 12, baseline, size, C.late);
  }
  if (above) {
    var t2 = '↑ ' + above.name + ' 高于 ' + vmNoteName(view.keyboard.highKey) + (above.extra > 0 ? ' +' + above.extra : '');
    var w2 = uiTextW(t2, size) + 12;
    var x2 = b.x + b.width - 6 - w2;
    fillRect(x2, baseline - 12, w2, 16, uiWithAlpha(C.bg, 0.78));
    textAt(t2, x2 + 6, baseline, size, C.late);
  }
}

// ---------------------------------------------------------------- paint

// onresize 由 v8ui 盒子触发，拖动外层窗口本身不会改变盒子。
// 在低优先级任务中同步两个视图的 rect，避免在 paint / onresize 里递归改尺寸。
var uiHost = this;
var uiSizeTask = null;
var uiSizeWatching = false;
var uiSizeError = false;
var uiCanvasWidth = 0;
var uiCanvasHeight = 0;
var uiPendingSize = null;
var uiScale = 1;

function uiStopSizing() {
  if (uiSizeWatching) uiSizeTask.cancel();
  uiSizeWatching = false;
  uiPendingSize = null;
}

function uiFitWindow() {
  try {
    var wind = uiHost.patcher.wind;
    if (!wind || !wind.visible) { uiStopSizing(); return; }
    var size = wind.size;
    if (!size) return;
    var w = Math.round(size[0]), h = Math.round(size[1]);
    if (!(w > 0 && h > 0 && isFinite(w) && isFinite(h))) return;
    if (uiCanvasWidth === w && uiCanvasHeight === h) {
      uiPendingSize = null;
      return;
    }
    var rect = [0, 0, w, h];
    // 等宿主绘制确认。若组合属性未生效，分开设置两种布局一次，避免重复写入。
    if (uiPendingSize && uiPendingSize.w === w && uiPendingSize.h === h) {
      if (uiPendingSize.retried || uiNow() - uiPendingSize.at < 150) return;
      uiPendingSize.retried = true;
      uiHost.box.setboxattr('patching_rect', rect);
      uiHost.box.setboxattr('presentation_rect', rect);
    } else {
      uiPendingSize = { w: w, h: h, at: uiNow(), retried: false };
      uiHost.box.setboxattr('rect', rect);
    }
    uiSizeError = false;
  } catch (err) {
    uiStopSizing();
    if (!uiSizeError && typeof post === 'function') post('YL 练琴窗调整尺寸失败：' + err + '\n');
    uiSizeError = true;
  }
}

function uiWatchSize() {
  if (uiSizeWatching || typeof Task !== 'function' || !uiHost || !uiHost.patcher || !uiHost.box) return;
  if (!uiSizeTask) {
    uiSizeTask = new Task(uiFitWindow, uiHost);
    uiSizeTask.interval = 33;
  }
  uiSizeWatching = true;
  uiSizeTask.repeat();
}

function notifydeleted() {
  uiStopSizing();
  if (uiSizeTask && typeof uiSizeTask.freepeer === 'function') uiSizeTask.freepeer();
  uiSizeTask = null;
}

/*
 * 记录一次真实 paint 的耗时与相邻帧间隔，决定是否降级视觉装饰。
 * - 只有播放中的连续帧才用帧间隔判断（停播/重开/长间隔不计入）。
 * - 连续 4 个慢帧才升级（bad → 2 级，否则 1 级）；降级后连续 40 个快帧才逐档恢复，
 *   升级/恢复都只向核心发一条 uiPerf，不产生周期消息。
 * - 降级级别通过 uiDegradeLevel 暴露给绘制函数与测试。
 */
function uiRecordPaint(startedAt, durationMs) {
  var p = uiPerf;
  p.paints++;
  var now = startedAt;
  var playing = !!(snap && snap.playing);
  // 帧间隔只在连续播放帧之间统计：停播/重新起播、非播放帧以及 >500ms 的重开间断
  // 都不参与，避免把暂停间隔或后台返回误判成播放帧变慢。
  if (playing) {
    if (p.lastPaintAt !== null && now > p.lastPaintAt) {
      var gap = now - p.lastPaintAt;
      if (gap > 0 && gap <= 500) {
        if (!settingsOpen) {
          p.playFrames++;
          if (gap > 25) p.over25++;
          if (gap > 50) p.slowIntervals++;
          if (gap > p.maxIntervalMs) p.maxIntervalMs = gap;
        }
        p.lastIntervalMs = gap;
        p.intervalEwma = p.intervalEwma > 0 ? p.intervalEwma * 0.85 + gap * 0.15 : gap;
      } else {
        p.intervalEwma = 0;
        p.lastIntervalMs = 0;
      }
    }
    p.lastPaintAt = now;
  } else {
    p.lastPaintAt = null;
    p.intervalEwma = 0;
    p.lastIntervalMs = 0;
  }
  if (durationMs >= 0 && durationMs < 500) {
    p.lastPaintMs = durationMs;
    if (durationMs > p.maxPaintMs) p.maxPaintMs = durationMs;
    p.paintEwma = p.paintEwma > 0 ? p.paintEwma * 0.8 + durationMs * 0.2 : durationMs;
    var curLevel = p.degrade;
    var lp = p.levelPaintMs[curLevel];
    p.levelPaintMs[curLevel] = lp > 0 ? lp * 0.8 + durationMs * 0.2 : durationMs;
    if (durationMs > UI_PAINT_WARN_MS) p.levelRawSlowFrames[curLevel]++;
  }
  var before = p.degrade;
  var paintSlow = p.paintEwma > UI_PAINT_WARN_MS;
  var paintBad = p.paintEwma > UI_PAINT_BAD_MS;
  if (p.degrade === 0) {
    // 正常档：播放帧间隔与 paint 耗时任一持续变慢即进入降级。
    var slow = paintSlow || (playing && p.intervalEwma > UI_INTERVAL_WARN_MS);
    var bad = paintBad || (playing && p.intervalEwma > UI_INTERVAL_BAD_MS);
    if (slow) { p.slowStreak++; p.fastStreak = 0; } else { p.slowStreak = 0; p.fastStreak = 0; }
    var target = bad ? 2 : (slow ? 1 : 0);
    if (target > 0 && p.slowStreak >= 4) p.degrade = target;
  } else {
    // 已在降级：此时更长的帧间隔来自核心按本窗口报告主动降帧，不能再当作“仍然太慢”的证据
    // （否则 20/33ms 的送帧节奏会让恢复条件永远不成立）。升级与恢复只看 paint 自身耗时。
    if (paintSlow) { p.slowStreak++; p.fastStreak = 0; } else { p.fastStreak++; p.slowStreak = 0; }
    var fastPaint = p.paintEwma < UI_FAST_PAINT_MS;
    // 用本档实测耗时 × 先前学到的档位倍率估计上一档开销；预计回到上一档仍超 WARN
    // 就不恢复，消除稳定负载下 0↔1 的周期性试探（负载变轻时该估计随实测一起下降）。
    var nominalFactor = p.degrade === 1 ? UI_RECOVER_FACTOR_1 : UI_RECOVER_FACTOR_2;
    if (p.paintFactor[p.degrade] > nominalFactor
        && p.fastStreak >= UI_RECOVER_RECHECK_FRAMES) {
      // 保守倍率只应阻止“确实持续慢”的恢复；长时间稳定快帧后回到名义倍率再试，
      // 避免一次旧负载留下的 2.2 倍率永久卡住后来变轻的负载。
      p.paintFactor[p.degrade] = nominalFactor;
      p.fastStreak = 0;
    }
    var predictedHigher = p.levelPaintMs[p.degrade] * p.paintFactor[p.degrade];
    var recoverPaintOk = p.levelPaintMs[p.degrade] <= 0 || predictedHigher < UI_PAINT_WARN_MS;
    var canTryRecover = p.paints > p.recoveryBackoffUntil[p.degrade];
    var canRecover = p.fastStreak >= UI_RECOVER_FRAMES && fastPaint && recoverPaintOk && canTryRecover;
    // 帧间隔包含上一帧 paint 自身耗时；恢复时单独检查送帧节奏（interval - 本档 paint），
    // 否则 20/33 ms 核心送帧叠加正常 paint 后会超过 23/36 ms 的恢复上限，形成死锁。
    var cadenceEwma = p.intervalEwma - Math.max(0, p.levelPaintMs[p.degrade]);
    if (cadenceEwma < 0) cadenceEwma = 0;
    if (p.degrade === 1 && paintBad && p.slowStreak >= 4) {
      p.degrade = 2;
    } else if (p.degrade === 2 && canRecover && (!playing || cadenceEwma <= UI_RECOVER_MAX_INTERVAL_2)) {
      p.recoveryGuardUntil[2] = p.paints + UI_RECOVER_GUARD_FRAMES;
      p.degrade = 1; // 先降一档；若 1 级仍快则再回 0（避免 2→0→2 振荡）
    } else if (p.degrade === 1 && canRecover && (!playing || cadenceEwma <= UI_RECOVER_MAX_INTERVAL_1)) {
      // 只有实际帧间隔也回到 1 级自身节奏附近才回 0：若宿主/外部仍持续以 25/30ms 出帧，
      // 留在 1 级而不是 0↔1 反复切换。
      p.recoveryGuardUntil[1] = p.paints + UI_RECOVER_GUARD_FRAMES;
      p.degrade = 0;
      p.recoveries++;
    }
  }
  if (p.degrade !== before) {
    uiDegradeLevel = p.degrade;
    if (p.degrade > 0) p.downgrades++;
    if (p.degrade > before && p.paints <= p.recoveryGuardUntil[p.degrade]) {
      var prevLevel = before;
      if (p.levelRawSlowFrames[prevLevel] >= UI_RAW_SLOW_FRAMES) {
        // 恢复后连续多个原始慢帧（非 EWMA 尾迹）说明该档确实仍慢：按实测比值
        // 抬高倍率，避免稳定慢负载周期恢复；之后仍会按长快帧窗口重估。
        var nominal = p.degrade === 1 ? UI_RECOVER_FACTOR_1 : UI_RECOVER_FACTOR_2;
        var measured = (p.levelPaintMs[p.degrade] > 0 && p.levelPaintMs[prevLevel] > 0)
          ? p.levelPaintMs[prevLevel] / p.levelPaintMs[p.degrade] : UI_FACTOR_MAX;
        if (!isFinite(measured)) measured = UI_FACTOR_MAX;
        if (measured < nominal) measured = nominal;
        if (measured > UI_FACTOR_MAX) measured = UI_FACTOR_MAX;
        p.paintFactor[p.degrade] = Math.max(p.paintFactor[p.degrade], measured);
        p.recoveryGuardUntil[p.degrade] = 0;
      } else {
        // 恢复后保护窗内只有少数原始慢帧：这是新的瞬时尖峰，不把倍率永久抬高；
        // 先退避一段时间再重试，避免连续卡顿导致的反复试探。
        p.recoveryBackoffUntil[p.degrade] = p.paints + UI_RECOVER_BACKOFF_FRAMES;
        p.recoveryGuardUntil[p.degrade] = 0;
      }
    }
    p.levelRawSlowFrames[p.degrade] = 0;
    p.slowStreak = 0;
    p.fastStreak = 0;
    uiEmit(['uiPerf', p.degrade, Math.round(p.paintEwma * 10) / 10, Math.round(p.intervalEwma * 10) / 10]);
  }
}

function paint() {
  uiFontSize = null;
  var paintStartedAt = uiNow();
  var size = mgraphics.size;
  var W = Number(size && size[0]) || 0;
  var H = Number(size && size[1]) || 0;
  if (!(W > 0 && H > 0)) return;
  uiCanvasWidth = W;
  uiCanvasHeight = H;
  uiWatchSize();
  // 超小窗口以等比逻辑坐标重排，绘图和鼠标共享同一换算，不裁切或补边。
  uiScale = Math.min(1, W / 480, H / 340);
  if (uiScale < 1 && mgraphics.scale && mgraphics.save && mgraphics.restore) {
    mgraphics.save();
    try {
      mgraphics.scale(uiScale, uiScale);
      uiPaintContent(W / uiScale, H / uiScale);
    } finally {
      mgraphics.restore();
    }
  } else {
    uiScale = 1;
    uiPaintContent(W, H);
  }
  uiRecordPaint(paintStartedAt, uiNow() - paintStartedAt);
}

function uiPaintContent(W, H) {
  var now = uiNow();

  // 生命周期：脚本初始化已发一次；首帧再报一次确保核心已开始监听（加载期 outlet 可能尚未生效）；
  // 停绘超过租约窗口后重新绘制视为窗口重开/返回，先清旧反馈时间线再补一次 uiHello。
  var first = uiLastPaintAt === null;
  var reconnect = uiWakeRequested || (!first && now - uiLastPaintAt > UI_HELLO_GAP_MS);
  uiLastPaintAt = now;
  uiWakeRequested = false;
  if (first || reconnect) uiSendHello(!first);

  fillRect(0, 0, W, H, C.bg);
  var s = snap;
  uiLastView = null;
  uiLastFeedback = null;
  uiLastDisplay = null;

  var layout = uiEnsureLayout(W, H);
  uiLayout = layout;
  hitRegions = layout.hits;

  if (s) {
    if (s.route.state === 'active') {
      uiExecCmds(layout.topCmds);
      if (!settingsOpen) {
        var display = vmDisplayBeat(s, now);
        var fbOn = s.feedbackOn;
        var onsetList = [];
        for (var pk in uiOnsets) {
          if (Object.prototype.hasOwnProperty.call(uiOnsets, pk)) onsetList.push(uiOnsets[pk]);
        }
        var fb = fbOn
          ? vmComputeFeedback(onsetList, uiTrails, now, s.keyboardSize)
          : { symbols: [], trails: [] };
        var view = buildPracticeView({
          x: layout.content.x, y: layout.content.y, width: layout.content.w, height: layout.content.h,
          keyboardSize: s.keyboardSize,
          currentBeat: display.beat, previewBeats: s.previewBeats, beatsPerBar: s.beatsPerBar,
          occurrences: winData ? winData.occurrences : [],
          preparedWindow: winData ? winData.prepared : null,
          loopActive: winData ? winData.loopActive : false,
          loopMarkers: winData ? winData.loopMarkers : [],
          livePitches: s.livePitches,
          sustains: fbOn ? s.sustains : [],
          trails: fbOn ? uiTrails : [],
          nowMs: now, displayMode: s.displayMode, feedbackOn: fbOn
        });
        drawPractice(view, s, fb, display);
        uiLastView = view;
        uiLastFeedback = fb;
        uiLastDisplay = display;
      }
      uiExecCmds(layout.overlayCmds);
    } else {
      uiExecCmds(layout.overlayCmds);
    }
    if (uiHover && hitRegions.indexOf(uiHover) >= 0) {
      uiRoundFill(uiHover.x, uiHover.y, uiHover.w, uiHover.h, [1, 1, 1, 0.09], 16);
    }
    if (s.seq !== null && s.seq !== lastAckedSeq) {
      lastAckedSeq = s.seq;
      uiEmit(['uiAck', s.seq]);
    }
  } else {
    textCentered('正在等待 Live 数据…', W / 2, H / 2, 14, C.muted);
  }
}

// ---------------------------------------------------------------- 交互

function uiOpenSettings() {
  if (settingsOpen) return;
  settingsOpen = true;
  diagOpen = false;
  settingsScroll = 0;
  settingsSelected = '';
  uiEnsureDraft(true);
  uiLocalRev++;
  uiEmit(['settingsOpen', 1]);
  uiInvalidateLayout();
  uiRequestRedraw();
}

function uiCloseSettings() {
  if (diagOpen) {
    diagOpen = false;
    uiDiagData = null;
    uiEmit(['diag', 0]);
  }
  settingsOpen = false;
  settingsDraft = {};
  settingsSelected = '';
  settingsScroll = 0;
  settingsScrollMax = 0;
  uiLocalRev++;
  uiEmit(['settingsOpen', 0]);
  uiInvalidateLayout();
  uiRequestRedraw();
}

function uiApplySettings() {
  var tracks = uiCurrentTracks();
  var list = [];
  var copy = {};
  for (var i = 0; i < tracks.length; i++) {
    var tr = tracks[i];
    var role = Object.prototype.hasOwnProperty.call(settingsDraft, tr.key)
      ? uiNormRole(settingsDraft[tr.key]) : uiTrackBaseRole(tr);
    if (tr.isPlayingTrack) role = 'none';            // 弹奏轨禁选
    if (tr.missing) role = uiTrackBaseRole(tr);      // 缺失轨道不猜测
    list.push({ key: tr.key, role: role });
    copy[tr.key] = role;
  }
  uiAppliedDraft = copy;
  uiAppliedRev = uiTracksRev;
  if (list.length > 0) uiEmit(['applyRoles', JSON.stringify(list)]);
  uiCloseSettings();
}

function uiHandle(r) {
  if (!r) return;
  var action = r.action;
  if (action === 'set') {
    uiEmit(['set', r.a, r.b]);
  } else if (action === 'panic') {
    uiEmit(['panic']);
  } else if (action === 'settingsToggle') {
    if (settingsOpen) uiCloseSettings();
    else uiOpenSettings();
  } else if (action === 'applyRoles') {
    uiApplySettings();
  } else if (action === 'cancelSettings') {
    uiCloseSettings();
  } else if (action === 'statusBtn') {
    if (r.a === 'settings' || r.a === 'confirm') uiOpenSettings();
    else if (r.a === 'retry') uiEmit(['retry']);
    else if (r.a === 'panic') uiEmit(['panic']);
  } else if (action === 'retry') {
    uiEmit(['retry']);
  } else if (action === 'roleSelect') {
    var key = String(r.a);
    settingsDraft[key] = uiNormRole(r.b);
    uiDraftRev++;
    uiLocalRev++;
    uiInvalidateLayout();
    uiRequestRedraw();
  } else if (action === 'trackSelect') {
    var k2 = String(r.a);
    settingsSelected = settingsSelected === k2 ? '' : k2;
    uiLocalRev++;
    uiInvalidateLayout();
    uiRequestRedraw();
  } else if (action === 'scroll') {
    var delta = Number(r.a) || 0;
    settingsScroll = uiClamp(settingsScroll + delta, 0, settingsScrollMax);
    uiLocalRev++;
    uiInvalidateLayout();
    uiRequestRedraw();
  } else if (action === 'diagToggle') {
    diagOpen = !diagOpen;
    if (!diagOpen) {
      uiDiagData = null;
      uiDiagRev++;
    }
    uiLocalRev++;
    uiEmit(['diag', diagOpen ? 1 : 0]);
    uiInvalidateLayout();
    uiRequestRedraw();
  }
}

var uiHover = null;
function uiHit(x, y) {
  x /= uiScale;
  y /= uiScale;
  for (var i = hitRegions.length - 1; i >= 0; i--) {
    var r = hitRegions[i];
    if (x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h) return r;
  }
  return null;
}

function onidle(x, y) {
  var next = uiHit(x, y);
  if (uiHover === next) return;
  uiHover = next;
  uiRequestRedraw();
}

function onidleout() { onidle(-1, -1); }

function onclick(x, y, but) {
  if (but === 2) return; // 忽略右键
  if (typeof x !== 'number' || typeof y !== 'number') return;
  var r = uiHit(x, y);
  if (!r) return;
  uiHandle(r);
  // 外部命令没有本地状态变更，停绘后点击也要给 paint 一次重连机会。
  if (uiLastPaintAt === null || uiNow() - uiLastPaintAt > UI_HELLO_GAP_MS) uiRequestRedraw();
}

function onresize() {
  // 尺寸变化：热区、布局缓存与文字测量缓存全部失效；几何只影响布局，不改拍位/音高。
  uiInvalidateLayout();
  uiHover = null;
  uiTextCache = {};
  uiTextCacheCount = 0;
  uiRequestRedraw();
}

// 脚本加载完成即汇报一次（若此时 outlet 尚不可用，首帧 paint 会补发）。
try {
  uiSendHello();
} catch (e0) { /* 首帧 paint 重试 */ }
