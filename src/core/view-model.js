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
