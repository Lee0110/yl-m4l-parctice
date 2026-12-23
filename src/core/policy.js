'use strict';

/*
 * 手部策略与默认设置（纯函数，PRD 5.5.2 / 5.1.5 / 5.8.1）。
 * 手部模式：'both' | 'leftOnly' | 'rightOnly'
 * 角色：'left' | 'right' | 'unsplit'
 */

var HAND_NONE = 'none';
var HAND_BOTH = 'both';
var HAND_LEFT_ONLY = 'leftOnly';
var HAND_RIGHT_ONLY = 'rightOnly';

var ROLE_LEFT = 'left';
var ROLE_RIGHT = 'right';
var ROLE_UNSPLIT = 'unsplit';

var DEFAULT_SETTINGS = {
  handMode: HAND_BOTH,      // 双手
  demoOn: false,            // 示范关
  accompanyOn: false,       // 伴弹关
  previewBeats: 8,          // 预览 8 拍
  lowKey: 36,               // 低键 MIDI 36 (C2)
  feedbackOn: true,         // 反馈开
  hitMs: 40,                // 命中 ±40 ms
  earlyLateMs: 150,         // 早晚 ±150 ms
  calibrationMs: 0,         // 延迟校准 0 ms
  showDiagnostics: false,   // 诊断页收起（UI 状态，不持久化也可）
};

function normalizeHandMode(mode) {
  if (mode === HAND_LEFT_ONLY || mode === HAND_RIGHT_ONLY || mode === HAND_BOTH) return mode;
  return HAND_BOTH;
}

function normalizeSettings(settings) {
  var s = Object.assign({}, DEFAULT_SETTINGS, settings || {});
  s.handMode = normalizeHandMode(s.handMode);
  s.demoOn = !!s.demoOn;
  s.accompanyOn = !!s.accompanyOn;
  s.feedbackOn = !!s.feedbackOn;
  if (s.handMode === HAND_BOTH) s.accompanyOn = false; // 双手模式伴弹忽略并置关
  if ([4, 8, 16].indexOf(s.previewBeats) < 0) s.previewBeats = 8;
  s.lowKey = 36; // P0 固定 C2–C6；P1 才做音区平移
  s.hitMs = clampNumber(s.hitMs, 40, 0, 2000);
  s.earlyLateMs = clampNumber(s.earlyLateMs, 150, 0, 5000);
  s.calibrationMs = clampNumber(s.calibrationMs, 0, -200, 200);
  return s;
}

function clampNumber(v, fallback, min, max) {
  var n = Number(v);
  if (!isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/*
 * 根据已归一的设置计算策略结果。
 * visibleRoles: 瀑布/窗口中显示的目标角色
 * demoRoles:    示范开关打开时设备自动演奏的角色（示范）
 * accompanyRoles: 单手模式下自动演奏另一只手的角色（伴弹）
 * autoRoles:    demoRoles ∪ accompanyRoles（设备通过 midiout 生成的全部音符）
 * hiddenRoles:  当前模式下被隐藏的角色
 */
function computePolicy(inputSettings) {
  var s = normalizeSettings(inputSettings);
  var visibleRoles = [];
  var demoRoles = [];
  var accompanyRoles = [];
  var hiddenRoles = [];

  if (s.handMode === HAND_BOTH) {
    visibleRoles = [ROLE_LEFT, ROLE_RIGHT, ROLE_UNSPLIT];
    hiddenRoles = [];
    if (s.demoOn) demoRoles = [ROLE_LEFT, ROLE_RIGHT, ROLE_UNSPLIT];
    // 双手模式伴弹恒关
  } else if (s.handMode === HAND_LEFT_ONLY) {
    visibleRoles = [ROLE_LEFT];
    hiddenRoles = [ROLE_RIGHT, ROLE_UNSPLIT];
    if (s.demoOn) demoRoles = [ROLE_LEFT];
    if (s.accompanyOn) accompanyRoles = [ROLE_RIGHT];
  } else { // rightOnly
    visibleRoles = [ROLE_RIGHT];
    hiddenRoles = [ROLE_LEFT, ROLE_UNSPLIT];
    if (s.demoOn) demoRoles = [ROLE_RIGHT];
    if (s.accompanyOn) accompanyRoles = [ROLE_LEFT];
  }

  var autoRoles = [];
  for (var i = 0; i < demoRoles.length; i++) autoRoles.push(demoRoles[i]);
  for (var j = 0; j < accompanyRoles.length; j++) {
    if (autoRoles.indexOf(accompanyRoles[j]) < 0) autoRoles.push(accompanyRoles[j]);
  }

  return {
    settings: s,
    handMode: s.handMode,
    demoOn: s.demoOn,
    accompanyOn: s.accompanyOn,       // 已归一：双手模式为 false
    effectiveAccompany: accompanyRoles.length > 0,
    visibleRoles: visibleRoles,
    demoRoles: demoRoles,
    accompanyRoles: accompanyRoles,
    autoRoles: autoRoles,
    hiddenRoles: hiddenRoles,
  };
}

function roleVisible(policy, role) {
  return policy.visibleRoles.indexOf(role) >= 0;
}

function roleAutoPlayed(policy, role) {
  return policy.autoRoles.indexOf(role) >= 0;
}

// 未分手目标在单手模式下被隐藏的数量（按目标出现计数）
function hiddenUnsplitCount(policy, targets) {
  if (policy.hiddenRoles.indexOf(ROLE_UNSPLIT) < 0) return 0;
  var n = 0;
  for (var i = 0; i < targets.length; i++) {
    if (targets[i].role === ROLE_UNSPLIT) n++;
  }
  return n;
}

// 角色显示名（中文沿用 PRD 叫法）
function roleLabel(role) {
  if (role === ROLE_LEFT) return '左手谱';
  if (role === ROLE_RIGHT) return '右手谱';
  if (role === ROLE_UNSPLIT) return '未分手谱';
  return '不参与';
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    HAND_NONE: HAND_NONE,
    HAND_BOTH: HAND_BOTH,
    HAND_LEFT_ONLY: HAND_LEFT_ONLY,
    HAND_RIGHT_ONLY: HAND_RIGHT_ONLY,
    ROLE_LEFT: ROLE_LEFT,
    ROLE_RIGHT: ROLE_RIGHT,
    ROLE_UNSPLIT: ROLE_UNSPLIT,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    normalizeSettings: normalizeSettings,
    computePolicy: computePolicy,
    roleVisible: roleVisible,
    roleAutoPlayed: roleAutoPlayed,
    hiddenUnsplitCount: hiddenUnsplitCount,
    roleLabel: roleLabel,
  };
}
