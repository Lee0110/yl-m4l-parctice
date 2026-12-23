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
