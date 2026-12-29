/* ===== engine.js ===== */
'use strict';

/*
 * YL 练琴设备 —— 纯逻辑核心（无 Max 依赖）
 *
 * 本文件同时被 Node 单测 require，并被 tools/build.mjs 拼接进 v8 运行时。
 * 约定：只放纯函数/纯状态类，不调用 Max 全局对象；不使用 import/export。
 */

function isNoteAttack(ev) {
  return !!ev && ev.type === 'noteOn' && ev.velocity > 0;
}

function isNoteRelease(ev) {
  return !!ev && (ev.type === 'noteOff' || (ev.type === 'noteOn' && ev.velocity === 0));
}

function statusExpectedLength(status) {
  if (status >= 0x80 && status <= 0xEF) {
    const hi = status & 0xF0;
    return (hi === 0xC0 || hi === 0xD0) ? 1 : 2;
  }
  switch (status) {
    case 0xF1: return 1;
    case 0xF2: return 2;
    case 0xF3: return 1;
    default: return 0; // F4 F5 F6 F7
  }
}

function makeChannelEvent(status, data) {
  const hi = status & 0xF0;
  const channel = status & 0x0F;
  const bytes = [status].concat(data);
  switch (hi) {
    case 0x80:
      return { type: 'noteOff', channel: channel, data: data, bytes: bytes, note: data[0], velocity: data[1] };
    case 0x90:
      return { type: 'noteOn', channel: channel, data: data, bytes: bytes, note: data[0], velocity: data[1] };
    case 0xA0:
      return { type: 'polyTouch', channel: channel, data: data, bytes: bytes, note: data[0], pressure: data[1] };
    case 0xB0:
      return { type: 'cc', channel: channel, data: data, bytes: bytes, controller: data[0], value: data[1] };
    case 0xC0:
      return { type: 'program', channel: channel, data: data, bytes: bytes, program: data[0] };
    case 0xD0:
      return { type: 'chanTouch', channel: channel, data: data, bytes: bytes, pressure: data[0] };
    case 0xE0:
      return { type: 'pitchBend', channel: channel, data: data, bytes: bytes, lsb: data[0], msb: data[1] };
    default:
      return { type: 'unknown', channel: channel, data: data, bytes: bytes };
  }
}

/*
 * 把 M4L midiin 的原始字节流重组成完整 MIDI 消息。
 * 每个事件保留原始字节顺序；realtime 字节可插在其它消息中间并立即输出。
 * 输入流异常时尽量按原字节透传，不丢数据。
 */
class MidiStreamParser {
  constructor() {
    this.reset();
  }

  reset() {
    this.runningStatus = 0;
    this.current = null;   // { status, data: [] }
    this.sysex = null;     // 累积中的 SysEx 字节（含 F0）
  }

  _emitCurrent(out) {
    const status = this.current.status;
    if (status >= 0x80 && status <= 0xEF) {
      out.push(makeChannelEvent(status, this.current.data.slice()));
    } else {
      out.push({
        type: 'system',
        channel: null,
        data: this.current.data.slice(),
        bytes: [status].concat(this.current.data),
      });
    }
    this.current = null;
  }

  feed(byte) {
    const out = [];
    if (typeof byte !== 'number' || !isFinite(byte)) return out;
    byte = (Math.floor(byte) & 0xFF);

    // Real-time 单字节消息：立即通过，不改变 running status / 解析状态
    if (byte >= 0xF8) {
      out.push({ type: 'realtime', channel: null, data: [byte], bytes: [byte] });
      return out;
    }

    // SysEx 累积中
    if (this.sysex) {
      if (byte === 0xF7) {
        this.sysex.push(byte);
        out.push({ type: 'sysex', channel: null, data: this.sysex.slice(1, -1), bytes: this.sysex.slice() });
        this.sysex = null;
        return out;
      }
      if (byte < 0x80) {
        this.sysex.push(byte);
        return out;
      }
      // 未以 F7 结束就遇到新状态字节：先把已收到的 SysEx 原样送出，再按新状态处理该字节
      out.push({ type: 'sysex', channel: null, data: this.sysex.slice(1), bytes: this.sysex.slice() });
      this.sysex = null;
    }

    // 状态字节
    if (byte & 0x80) {
      if (byte === 0xF0) {
        this.runningStatus = 0;
        this.current = null;
        this.sysex = [0xF0];
        return out;
      }
      if (byte === 0xF7) {
        this.runningStatus = 0;
        this.current = null;
        out.push({ type: 'sysex', channel: null, data: [], bytes: [0xF7] });
        return out;
      }
      if (byte < 0xF0) {
        this.runningStatus = byte;
        this.current = { status: byte, data: [] };
        return out;
      }
      // System Common 0xF1..0xF6
      this.runningStatus = 0;
      this.current = { status: byte, data: [] };
      if (statusExpectedLength(byte) === 0) {
        // F4/F5/F6：无数据字节，立即完成
        out.push({ type: 'system', channel: null, data: [], bytes: [byte] });
        this.current = null;
      }
      return out;
    }

    // 数据字节
    if (!this.current) {
      if (!this.runningStatus) {
        // 孤立数据字节：原样送出，不让流卡死
        out.push({ type: 'raw', channel: null, data: [byte], bytes: [byte] });
        return out;
      }
      this.current = { status: this.runningStatus, data: [] };
    }

    this.current.data.push(byte);
    if (this.current.data.length >= statusExpectedLength(this.current.status)) {
      this._emitCurrent(out);
    }
    return out;
  }
}

function arbKey(channel, pitch) {
  return (channel & 0x0F) * 128 + (pitch & 0x7F);
}

/*
 * 现场输入与设备示范音的松音仲裁（PRD v0.2 方案 B）。
 *
 * 对每个 (channel, pitch)：
 *  - liveHeld: 现场输入是否仍按住（Note On vel>0 置真；Note Off / vel0 Note On 置假）
 *  - demo: 设备当前生成的示范按住来源数（多条示范同音分别计数）
 * 只有 demo 归零且现场不再按住时才向 midiout 发一次 Note Off；否则暂缓。
 * 纯现场输入（无示范重叠）时每条现场释放消息按原始字节/力度转发，
 * 现场同音重复按下再松开也不会被吞；仅与示范重叠时暂缓现场 Note Off。
 * panic 对所有含 demo 的键发 Note Off 并清空计数。
 */
class MidiArbiter {
  constructor() {
    this.byKey = new Map();
  }

  _get(channel, pitch) {
    return this.byKey.get(arbKey(channel, pitch)) || null;
  }

  _ensure(channel, pitch) {
    const k = arbKey(channel, pitch);
    let e = this.byKey.get(k);
    if (!e) {
      e = { channel: channel & 0x0F, pitch: pitch & 0x7F, liveHeld: false, demo: 0 };
      this.byKey.set(k, e);
    }
    return e;
  }

  _cleanup(channel, pitch, e) {
    if (!e.liveHeld && e.demo <= 0) {
      this.byKey.delete(arbKey(channel, pitch));
    }
  }

  // 现场 Note On（velocity > 0）。返回需要转发的原始字节数组。
  liveNoteOn(channel, pitch, velocity, rawBytes) {
    const e = this._ensure(channel, pitch);
    e.liveHeld = true;
    return rawBytes ? rawBytes.slice() : [0x90 | (channel & 0x0F), pitch & 0x7F, velocity & 0x7F];
  }

  // 现场释放（Note Off，或力度 0 的 Note On）。无记录时按原字节透传。
  liveNoteRelease(channel, pitch, rawBytes) {
    const e = this._get(channel, pitch);
    if (!e) return rawBytes ? rawBytes.slice() : [];
    e.liveHeld = false;
    if (e.demo === 0) {
      const out = rawBytes ? rawBytes.slice() : [0x80 | (channel & 0x0F), pitch & 0x7F, 0];
      this._cleanup(channel, pitch, e);
      return out;
    }
    return [];
  }

  // 设备生成一个示范起音（通道已确定）。返回要发出的字节。
  demoNoteOn(channel, pitch, velocity) {
    const e = this._ensure(channel, pitch);
    e.demo += 1;
    const vel = Math.max(1, Math.min(127, Math.round(velocity || 0)));
    return [0x90 | (channel & 0x0F), pitch & 0x7F, vel];
  }

  // 释放一个示范活动音。仍有其它来源按住时不发 Note Off。
  demoNoteOff(channel, pitch) {
    const e = this._get(channel, pitch);
    if (!e || e.demo <= 0) return [];
    e.demo -= 1;
    if (!e.liveHeld && e.demo === 0) {
      this._cleanup(channel, pitch, e);
      return [0x80 | (channel & 0x0F), pitch & 0x7F, 0];
    }
    return [];
  }

  // 取消全部示范并清空计数；仅对已知含示范的键发 Note Off，不额外补发其它音。
  panic() {
    const out = [];
    this.byKey.forEach(function (e) {
      if (e.demo > 0) {
        out.push([0x80 | (e.channel & 0x0F), e.pitch & 0x7F, 0]);
      }
    });
    this.byKey.clear();
    return out;
  }

  // 现场仍按住的音高（去重、升序），用于实按层/诊断。
  getLivePitches() {
    const set = new Set();
    this.byKey.forEach(function (e) {
      if (e.liveHeld) set.add(e.pitch);
    });
    return Array.from(set).sort(function (a, b) { return a - b; });
  }

  getDemoPitches() {
    const set = new Set();
    this.byKey.forEach(function (e) {
      if (e.demo > 0) set.add(e.pitch);
    });
    return Array.from(set).sort(function (a, b) { return a - b; });
  }

  getCounts(channel, pitch) {
    const e = this._get(channel, pitch);
    return e ? { live: e.liveHeld ? 1 : 0, demo: e.demo } : { live: 0, demo: 0 };
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MidiStreamParser: MidiStreamParser,
    MidiArbiter: MidiArbiter,
    isNoteAttack: isNoteAttack,
    isNoteRelease: isNoteRelease,
  };
}


/* ===== policy.js ===== */
'use strict';

/*
 * 手部策略与默认设置（纯函数，PRD 5.5.2 / 5.1.5 / 5.8.1）。
 * 手部模式：'both' | 'leftOnly' | 'rightOnly'
 * 角色：'left' | 'right' | 'unsplit'
 * 显示模式（PRD2 §3.3）：'hands'（左右手，默认）| 'notes'（音名）
 */

var HAND_NONE = 'none';
var HAND_BOTH = 'both';
var HAND_LEFT_ONLY = 'leftOnly';
var HAND_RIGHT_ONLY = 'rightOnly';

var ROLE_LEFT = 'left';
var ROLE_RIGHT = 'right';
var ROLE_UNSPLIT = 'unsplit';

var DISPLAY_HANDS = 'hands';
var DISPLAY_NOTES = 'notes';

var DEFAULT_SETTINGS = {
  handMode: HAND_BOTH,      // 双手
  demoOn: false,            // 示范关
  accompanyOn: false,       // 伴弹关
  previewBeats: 8,          // 预览 8 拍
  keyboardSize: 49,         // 仅影响显示音域，不改变 MIDI 音高
  lowKey: 36,               // 由键数派生，兼容旧 Set
  feedbackOn: true,         // 反馈开
  hitMs: 40,                // 命中 ±40 ms
  earlyLateMs: 150,         // 早晚 ±150 ms
  calibrationMs: 0,         // 延迟校准 0 ms
  displayMode: DISPLAY_HANDS, // 音块显示：左右手 / 音名
  showDiagnostics: false,   // 诊断页默认收起（运行时状态，不随 Set 持久化，见 settings-state.js）
};

function normalizeHandMode(mode) {
  if (mode === HAND_LEFT_ONLY || mode === HAND_RIGHT_ONLY || mode === HAND_BOTH) return mode;
  return HAND_BOTH;
}

function normalizeDisplayMode(mode) {
  if (mode === DISPLAY_HANDS || mode === DISPLAY_NOTES) return mode;
  return DISPLAY_HANDS;
}

function normalizeSettings(settings) {
  var s = Object.assign({}, DEFAULT_SETTINGS, settings || {});
  s.handMode = normalizeHandMode(s.handMode);
  s.demoOn = !!s.demoOn;
  s.accompanyOn = !!s.accompanyOn;
  s.feedbackOn = !!s.feedbackOn;
  if (s.handMode === HAND_BOTH) s.accompanyOn = false; // 双手模式伴弹忽略并置关
  if ([4, 8, 16].indexOf(s.previewBeats) < 0) s.previewBeats = 8;
  if ([49, 61, 88].indexOf(s.keyboardSize) < 0) s.keyboardSize = DEFAULT_SETTINGS.keyboardSize;
  s.lowKey = s.keyboardSize === 88 ? 21 : 36;
  s.hitMs = clampNumber(s.hitMs, 40, 0, 2000);
  s.earlyLateMs = clampNumber(s.earlyLateMs, 150, 0, 5000);
  // PRD2 §5.2：命中窗口不得大于早晚窗口；超出时收紧命中窗口，不放宽早晚提示
  if (s.hitMs > s.earlyLateMs) s.hitMs = s.earlyLateMs;
  s.calibrationMs = clampNumber(s.calibrationMs, 0, -200, 200);
  s.displayMode = normalizeDisplayMode(s.displayMode);
  s.showDiagnostics = !!s.showDiagnostics;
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
    DISPLAY_HANDS: DISPLAY_HANDS,
    DISPLAY_NOTES: DISPLAY_NOTES,
    DEFAULT_SETTINGS: DEFAULT_SETTINGS,
    normalizeDisplayMode: normalizeDisplayMode,
    normalizeSettings: normalizeSettings,
    computePolicy: computePolicy,
    roleVisible: roleVisible,
    roleAutoPlayed: roleAutoPlayed,
    hiddenUnsplitCount: hiddenUnsplitCount,
    roleLabel: roleLabel,
  };
}


/* ===== settings-state.js ===== */
'use strict';

/*
 * 设置、轨道身份与持久状态（PRD2 §3.3 / §5，纯逻辑，零运行依赖）。
 *
 * 设计要点：
 *  - 持久状态只含：版本、可持久化的设置、角色记录 [{ id, fingerprint, role }]。
 *    运行时的轨道 key（LiveAPI 对象 id）只保存在当前会话绑定中，不写入状态。
 *  - 编码为 base64url(UTF-8(JSON))，无空格、无 = 填充，可安全放进 Max symbol / pattr；
 *    UTF-8、base64url、SHA-256 均在本模块内用纯 JS 实现，不依赖 Buffer / TextEncoder / DOM。
 *  - 轨道身份 = MIDI clips 元数据 + 规范化 notes 内容的稳定哈希，不含轨名、轨序、轨 key、
 *    clip key、note_id。空轨 / 非 MIDI 轨指纹为空，永不参与自动恢复。
 *  - 只有「指纹非空、候选轨唯一、非弹奏轨、无多条记录争用同一身份」才自动恢复角色；
 *    其余返回 pending（歧义 / 弹奏轨 / 冲突）或 missing（已删除 / 空轨）未决记录。
 *  - 弹奏轨、不参与轨或无关轨的歧义一律不猜测，保留旧记录供 UI 提示，不擅自删除。
 *
 * 本文件在 Max v8 拼接包中与其他 core 模块共享全局作用域：除单个 `SS` 命名空间外
 * 不声明任何顶层名字，内部实现全部包在 IIFE 中。
 */

var SS = (function () {
  'use strict';

  var stateVersion = 1;

  var policyApi = null;

  function getPolicy() {
    if (policyApi) return policyApi;
    // Max v8 拼接包：policy.js 已在同一作用域提供这两个全局声明
    return { normalizeSettings: normalizeSettings, DEFAULT_SETTINGS: DEFAULT_SETTINGS };
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function truthy(v) {
    if (Array.isArray(v)) v = v[0];
    return v === true || v === 1 || v === '1' || v === 'true';
  }

  // ---------------------------------------------------------------------------
  // 纯 JS UTF-8 / base64url / SHA-256（Max v8 无 Buffer / TextEncoder 时可用）
  // ---------------------------------------------------------------------------

  function utf8Encode(str) {
    var out = [];
    var len = str.length;
    for (var i = 0; i < len; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) {
        out.push(code);
      } else if (code < 0x800) {
        out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < len) {
          var low = str.charCodeAt(i + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            var cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
            out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
            i++;
            continue;
          }
        }
        out.push(0xef, 0xbf, 0xbd);
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        out.push(0xef, 0xbf, 0xbd);
      } else {
        out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return out;
  }

  function utf8Decode(bytes) {
    var chars = [];
    var i = 0;
    var len = bytes.length;
    while (i < len) {
      var b0 = bytes[i++];
      if (b0 < 0x80) {
        chars.push(String.fromCharCode(b0));
        continue;
      }
      var needed, cp, min;
      if ((b0 & 0xe0) === 0xc0) {
        needed = 1;
        cp = b0 & 0x1f;
        min = 0x80;
      } else if ((b0 & 0xf0) === 0xe0) {
        needed = 2;
        cp = b0 & 0x0f;
        min = 0x800;
      } else if ((b0 & 0xf8) === 0xf0) {
        needed = 3;
        cp = b0 & 0x07;
        min = 0x10000;
      } else {
        return null;
      }
      if (i + needed > len) return null;
      for (var j = 0; j < needed; j++) {
        var bx = bytes[i++];
        if ((bx & 0xc0) !== 0x80) return null;
        cp = (cp << 6) | (bx & 0x3f);
      }
      if (cp < min || cp > 0x10ffff) return null;
      if (cp >= 0xd800 && cp <= 0xdfff) return null;
      if (cp >= 0x10000) {
        cp -= 0x10000;
        chars.push(String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff)));
      } else {
        chars.push(String.fromCharCode(cp));
      }
    }
    return chars.join('');
  }

  var B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  var B64_LOOKUP = null;

  function base64UrlEncode(bytes) {
    var out = [];
    var i = 0;
    var len = bytes.length;
    while (i < len) {
      var b0 = bytes[i++];
      var has1 = i < len;
      var b1 = has1 ? bytes[i++] : 0;
      var has2 = i < len;
      var b2 = has2 ? bytes[i++] : 0;
      var triple = (b0 << 16) | (b1 << 8) | b2;
      out.push(B64_CHARS.charAt((triple >>> 18) & 63));
      out.push(B64_CHARS.charAt((triple >>> 12) & 63));
      if (has1) out.push(B64_CHARS.charAt((triple >>> 6) & 63));
      if (has2) out.push(B64_CHARS.charAt(triple & 63));
    }
    return out.join('');
  }

  function base64UrlDecode(str) {
    if (!B64_LOOKUP) {
      B64_LOOKUP = {};
      for (var k = 0; k < B64_CHARS.length; k++) B64_LOOKUP[B64_CHARS.charAt(k)] = k;
    }
    var len = str.length;
    if (len % 4 === 1) return null;
    var bytes = [];
    var i = 0;
    while (i < len) {
      var remain = len - i;
      var take = remain >= 4 ? 4 : remain;
      var c0, c1, c2, c3;
      var s0 = str.charAt(i);
      if (!hasOwn(B64_LOOKUP, s0)) return null;
      c0 = B64_LOOKUP[s0];
      var s1 = str.charAt(i + 1);
      if (!hasOwn(B64_LOOKUP, s1)) return null;
      c1 = B64_LOOKUP[s1];
      if (take === 2) {
        bytes.push(((c0 << 2) | (c1 >> 4)) & 0xff);
      } else {
        var s2 = str.charAt(i + 2);
        if (!hasOwn(B64_LOOKUP, s2)) return null;
        c2 = B64_LOOKUP[s2];
        if (take === 3) {
          bytes.push(((c0 << 2) | (c1 >> 4)) & 0xff);
          bytes.push(((c1 << 4) | (c2 >> 2)) & 0xff);
        } else {
          var s3 = str.charAt(i + 3);
          if (!hasOwn(B64_LOOKUP, s3)) return null;
          c3 = B64_LOOKUP[s3];
          bytes.push(((c0 << 2) | (c1 >> 4)) & 0xff);
          bytes.push(((c1 << 4) | (c2 >> 2)) & 0xff);
          bytes.push(((c2 << 6) | c3) & 0xff);
        }
      }
      i += take;
    }
    return bytes;
  }

  var SHA256_K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];

  // 复用 64 字消息表，避免每个 64 字节块都分配/回收一次数组。
  var SHA256_W = new Array(64);

  function sha256Compress(H, block) {
    var w = SHA256_W;
    var K = SHA256_K;
    var i;
    for (i = 0; i < 16; i++) {
      w[i] = (block[i * 4] << 24) | (block[i * 4 + 1] << 16) | (block[i * 4 + 2] << 8) | block[i * 4 + 3];
    }
    for (i = 16; i < 64; i++) {
      var x = w[i - 15];
      var y = w[i - 2];
      var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    var a = H[0], b = H[1], c = H[2], d = H[3];
    var e = H[4], f = H[5], g = H[6], h = H[7];
    for (i = 0; i < 64; i++) {
      var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      var ch = (e & f) ^ (~e & g);
      var t1 = (h + S1 + ch + K[i] + w[i]) | 0;
      var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var t2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0;
    H[1] = (H[1] + b) | 0;
    H[2] = (H[2] + c) | 0;
    H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0;
    H[5] = (H[5] + f) | 0;
    H[6] = (H[6] + g) | 0;
    H[7] = (H[7] + h) | 0;
  }

  // SHA-256(UTF-8(str))，返回 64 位小写十六进制。逐字节喂入，避免为大谱面建立整块字节数组。
  function sha256Hex(str) {
    str = String(str);
    var H = [
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    var block = new Array(64);
    var blockLen = 0;
    var totalBytes = 0;
    var compress = sha256Compress;
    var len = str.length;
    var i;
    for (i = 0; i < len; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) {
        // 指纹串几乎全为 ASCII：直接按 64 字节块填表，避免逐字节函数调用。
        block[blockLen++] = code;
        totalBytes++;
        if (blockLen === 64) { compress(H, block); blockLen = 0; }
        continue;
      }
      var nbytes = 0;
      var b0 = 0, b1 = 0, b2 = 0, b3 = 0;
      if (code < 0x800) {
        nbytes = 2;
        b0 = 0xc0 | (code >> 6);
        b1 = 0x80 | (code & 0x3f);
      } else if (code >= 0xd800 && code <= 0xdbff) {
        var low = i + 1 < len ? str.charCodeAt(i + 1) : 0;
        if (low >= 0xdc00 && low <= 0xdfff) {
          var cp = 0x10000 + ((code - 0xd800) << 10) + (low - 0xdc00);
          nbytes = 4;
          b0 = 0xf0 | (cp >> 18);
          b1 = 0x80 | ((cp >> 12) & 0x3f);
          b2 = 0x80 | ((cp >> 6) & 0x3f);
          b3 = 0x80 | (cp & 0x3f);
          i++;
        } else {
          nbytes = 3;
          b0 = 0xef; b1 = 0xbf; b2 = 0xbd;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        nbytes = 3;
        b0 = 0xef; b1 = 0xbf; b2 = 0xbd;
      } else {
        nbytes = 3;
        b0 = 0xe0 | (code >> 12);
        b1 = 0x80 | ((code >> 6) & 0x3f);
        b2 = 0x80 | (code & 0x3f);
      }
      block[blockLen++] = b0; totalBytes++;
      if (blockLen === 64) { compress(H, block); blockLen = 0; }
      block[blockLen++] = b1; totalBytes++;
      if (blockLen === 64) { compress(H, block); blockLen = 0; }
      if (nbytes >= 3) {
        block[blockLen++] = b2; totalBytes++;
        if (blockLen === 64) { compress(H, block); blockLen = 0; }
      }
      if (nbytes === 4) {
        block[blockLen++] = b3; totalBytes++;
        if (blockLen === 64) { compress(H, block); blockLen = 0; }
      }
    }

    var bitHi = Math.floor(totalBytes / 0x20000000);
    var bitLo = (totalBytes * 8) >>> 0;
    block[blockLen++] = 0x80;
    totalBytes++;
    if (blockLen === 64) { compress(H, block); blockLen = 0; }
    while (blockLen !== 56) {
      block[blockLen++] = 0;
      if (blockLen === 64) { compress(H, block); blockLen = 0; }
    }
    block[56] = (bitHi >>> 24) & 0xff;
    block[57] = (bitHi >>> 16) & 0xff;
    block[58] = (bitHi >>> 8) & 0xff;
    block[59] = bitHi & 0xff;
    block[60] = (bitLo >>> 24) & 0xff;
    block[61] = (bitLo >>> 16) & 0xff;
    block[62] = (bitLo >>> 8) & 0xff;
    block[63] = bitLo & 0xff;
    sha256Compress(H, block);

    var hex = '';
    for (i = 0; i < 8; i++) {
      var part = (H[i] >>> 0).toString(16);
      while (part.length < 8) part = '0' + part;
      hex += part;
    }
    return hex;
  }

  // ---------------------------------------------------------------------------
  // 轨道结构指纹
  // ---------------------------------------------------------------------------

  /*
   * 生成轨道结构指纹：'fp1-' + SHA-256 前 128 位十六进制；空轨 / 非 MIDI 轨 / 无音符返回 ''。
   * 只读取 clips（MIDI 片段）的元数据与 notes 规范内容；轨名、轨序、track.key、
   * clip.key、note_id 与数组顺序均不参与。传入的 tracks[i] 需为已读取 notes 的快照结构
   * （与 lom-snapshot / score-sync 输出一致）；静音片段若未读音符，仅其元数据参与。
   */
  function fingerprintTrack(track) {
    if (!track || typeof track !== 'object') return '';
    var clips = track.clips;
    var isArr = Array.isArray;
    var isf = isFinite;
    var num = Number;
    var rnd = Math.round;
    var str = String;
    if (!isArr(clips) || !clips.length) return '';
    // 指纹在每次结构/内容变化时同步重算；Max 包脚本的全局函数查找很慢，
    // 所以把规范化和哈希放在局部闭包，保持旧规范串与 SHA-256 输出逐字节一致。
    function cnum(v, fb) {
      var raw = isArr(v) ? v[0] : v;
      if (raw === undefined || raw === null || raw === '') raw = fb;
      if (raw === undefined || raw === null) return '~';
      var n = num(raw);
      if (!isf(n)) return '~';
      n = rnd(n * 1000000) / 1000000;
      if (n === 0) n = 0;
      return str(n);
    }
    function cflag(v) {
      if (isArr(v)) v = v[0];
      return (v === true || v === 1 || v === '1' || v === 'true') ? '1' : '0';
    }
    function cnote(n) {
      if (!n || typeof n !== 'object') return '~';
      var startRaw = n.start_time !== undefined ? n.start_time : n.startTime;
      return cnum(n.pitch, undefined) + ',' + cnum(startRaw, undefined) + ',' +
        cnum(n.duration, undefined) + ',' + cnum(n.velocity, 100) + ',' +
        cflag(n.mute !== undefined ? n.mute : n.muted) + ',' +
        cnum(n.probability, 1) + ',' + cnum(n.velocity_deviation, 0) + ',' +
        cnum(n.release_velocity, 64);
    }
    var canon = [];
    var noteCount = 0;
    for (var i = 0; i < clips.length; i++) {
      var c = clips[i];
      if (!c || typeof c !== 'object') continue;
      if (cflag(c.is_midi_clip) !== '1') continue;
      var notes = isArr(c.notes) ? c.notes : [];
      var list = [];
      for (var j = 0; j < notes.length; j++) {
        if (notes[j]) {
          noteCount++;
          list.push(cnote(notes[j]));
        }
      }
      list.sort();
      var meta = cflag(c.muted) + ',' + cnum(c.start_time, 0) + ',' + cnum(c.end_time, 0) + ',' +
        cnum(c.start_marker, 0) + ',' + cnum(c.end_marker, 0) + ',' + cflag(c.looping) + ',' +
        cnum(c.loop_start, 0) + ',' + cnum(c.loop_end, 0);
      canon.push(meta + '|' + list.join(';'));
    }
    if (!canon.length || noteCount === 0) return '';
    canon.sort();
    return 'fp1-' + sha256Hex('SSFP1\n' + canon.join('\n')).slice(0, 32);
  }

  // ---------------------------------------------------------------------------
  // 持久状态：{ version, settings, records:[{ id, fingerprint, role }] }
  // ---------------------------------------------------------------------------

  // 仅保留可随 Set 保存的偏好；诊断开关不持久化（恢复后恒为 false）。
  function persistSettings(input) {
    var s = getPolicy().normalizeSettings(input || {});
    return {
      handMode: s.handMode,
      demoOn: s.demoOn,
      accompanyOn: s.accompanyOn,
      previewBeats: s.previewBeats,
      keyboardSize: s.keyboardSize,
      lowKey: s.lowKey,
      displayMode: s.displayMode,
      feedbackOn: s.feedbackOn,
      hitMs: s.hitMs,
      earlyLateMs: s.earlyLateMs,
      calibrationMs: s.calibrationMs,
      showDiagnostics: false,
    };
  }

  function normalizeRecords(list) {
    var out = [];
    if (!Array.isArray(list)) return out;
    var used = {};
    var seq = 1;
    for (var i = 0; i < list.length; i++) {
      var r = list[i];
      if (!r || typeof r !== 'object') continue;
      if (r.role !== 'left' && r.role !== 'right' && r.role !== 'unsplit') continue;
      var fp = r.fingerprint;
      if (typeof fp !== 'string' || fp.length === 0 || fp.length > 256) continue;
      var id = r.id;
      if (typeof id !== 'string' || id.length === 0 || id.length > 64 || hasOwn(used, '$' + id)) {
        do {
          id = 'r' + (seq++);
        } while (hasOwn(used, '$' + id));
      }
      used['$' + id] = true;
      out.push({ id: id, fingerprint: fp, role: r.role });
    }
    return out;
  }

  function createState(settings) {
    return { version: stateVersion, settings: persistSettings(settings), records: [] };
  }

  function normalizeState(state) {
    if (!state || typeof state !== 'object') return createState();
    return {
      version: stateVersion,
      settings: persistSettings(state.settings),
      records: normalizeRecords(state.records),
    };
  }

  // 状态 → 无空格 base64url 字符串（UTF-8 JSON）
  function encodeState(state) {
    var st = normalizeState(state);
    var recs = [];
    for (var i = 0; i < st.records.length; i++) {
      var r = st.records[i];
      recs.push([r.id, r.fingerprint, r.role]);
    }
    var payload = { v: stateVersion, s: st.settings, r: recs };
    return base64UrlEncode(utf8Encode(JSON.stringify(payload)));
  }

  // base64url 字符串 → 规范化状态；空 / 损坏 / 版本不符返回 null（由调用方回退默认状态）
  function decodeState(text) {
    if (typeof text !== 'string') return null;
    var raw = text.replace(/^\s+|\s+$/g, '');
    if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
    var bytes = base64UrlDecode(raw);
    if (!bytes) return null;
    var json = utf8Decode(bytes);
    if (json === null) return null;
    var payload;
    try {
      payload = JSON.parse(json);
    } catch (e) {
      return null;
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    if (payload.v !== stateVersion) return null;
    if (payload.s !== undefined && (payload.s === null || typeof payload.s !== 'object' || Array.isArray(payload.s))) {
      return null;
    }
    if (payload.r !== undefined && !Array.isArray(payload.r)) return null;
    var records = [];
    var list = payload.r || [];
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!Array.isArray(t) || t.length !== 3) continue;
      records.push({ id: t[0], fingerprint: t[1], role: t[2] });
    }
    return normalizeState({ version: payload.v, settings: payload.s || {}, records: records });
  }

  // ---------------------------------------------------------------------------
  // 角色身份会话：持久 records + 仅本次会话的绑定（record.id → runtime track key）
  // ---------------------------------------------------------------------------

  function createRoleIdentity(initial) {
    var state;
    if (typeof initial === 'string') {
      state = decodeState(initial);
      if (!state) state = createState();
    } else {
      state = normalizeState(initial);
    }

    var bindings = {}; // recordId -> runtime track key（绝不进入持久状态）
    var nextIdSeq = 1;
    var lastTracks = [];
    var infoByKey = {};
    var trackKeys = [];
    // 已计算过的轨道结构指纹：ScoreSync 快照带非枚举 _fpKey（只由指纹输入决定）。
    // 大量编辑时只重算被改轨，未改轨直接命中；上限防止长期会话积累旧内容。
    var fpCache = {};
    var fpCacheCount = 0;
    var applied = {};
    var pending = [];

    function findRecordIndex(id) {
      for (var i = 0; i < state.records.length; i++) {
        if (state.records[i].id === id) return i;
      }
      return -1;
    }

    function findRecordById(id) {
      var idx = findRecordIndex(id);
      return idx >= 0 ? state.records[idx] : null;
    }

    function allocRecordId() {
      var id;
      do {
        id = 'r' + (nextIdSeq++);
      } while (findRecordIndex(id) >= 0);
      return id;
    }

    function infoFor(key) {
      var tok = '$' + key;
      return hasOwn(infoByKey, tok) ? infoByKey[tok] : null;
    }

    function keyIsBound(key) {
      for (var id in bindings) {
        if (hasOwn(bindings, id) && bindings[id] === key) return true;
      }
      return false;
    }

    function boundRecordForKey(key) {
      for (var id in bindings) {
        if (hasOwn(bindings, id) && bindings[id] === key) return findRecordById(id);
      }
      return null;
    }

    function removeRecordById(id) {
      var idx = findRecordIndex(id);
      if (idx >= 0) state.records.splice(idx, 1);
      if (hasOwn(bindings, id)) delete bindings[id];
    }

    function removeUnboundRecordsByFp(fp) {
      if (!fp) return;
      for (var i = state.records.length - 1; i >= 0; i--) {
        var r = state.records[i];
        if (r.fingerprint !== fp) continue;
        if (hasOwn(bindings, r.id)) continue;
        state.records.splice(i, 1);
      }
    }

    function candidatesByFingerprint() {
      var map = {};
      for (var i = 0; i < trackKeys.length; i++) {
        var info = infoFor(trackKeys[i]);
        if (!info || !info.fingerprint) continue;
        var tok = '$' + info.fingerprint;
        if (!hasOwn(map, tok)) map[tok] = [];
        map[tok].push(info);
      }
      return map;
    }

    function rebuildView() {
      applied = {};
      pending = [];
      var i, rec, fp, cands;
      for (var id in bindings) {
        if (!hasOwn(bindings, id)) continue;
        rec = findRecordById(id);
        if (!rec) {
          delete bindings[id];
          continue;
        }
        if (!infoFor(bindings[id])) {
          delete bindings[id];
          continue;
        }
        applied[bindings[id]] = rec.role;
      }

      var candMap = candidatesByFingerprint();
      var fpCounts = {};
      for (i = 0; i < state.records.length; i++) {
        rec = state.records[i];
        if (hasOwn(bindings, rec.id)) continue;
        fp = rec.fingerprint || '';
        if (!fp) continue;
        var tok = '$' + fp;
        fpCounts[tok] = (fpCounts[tok] || 0) + 1;
      }

      for (i = 0; i < state.records.length; i++) {
        rec = state.records[i];
        if (hasOwn(bindings, rec.id)) continue;
        fp = rec.fingerprint || '';
        cands = fp && hasOwn(candMap, '$' + fp) ? candMap['$' + fp] : [];
        var candidateKeys = [];
        for (var j = 0; j < cands.length; j++) candidateKeys.push(cands[j].key);
        var status, reason;
        if (!fp) {
          status = 'missing';
          reason = 'empty_fingerprint';
        } else if (cands.length === 0) {
          status = 'missing';
          reason = 'not_found';
        } else if (cands.length > 1) {
          status = 'pending';
          reason = 'ambiguous';
        } else if (cands[0].isPlayingTrack) {
          status = 'pending';
          reason = 'playing_track';
        } else if (keyIsBound(cands[0].key)) {
          status = 'pending';
          reason = 'conflict';
        } else if ((fpCounts['$' + fp] || 0) > 1) {
          status = 'pending';
          reason = 'duplicate_records';
        } else {
          status = 'pending';
          reason = 'unresolved';
        }
        pending.push({
          id: rec.id,
          role: rec.role,
          fingerprint: fp,
          status: status,
          reason: reason,
          candidateKeys: candidateKeys,
        });
      }
    }

    function getView() {
      var a = {};
      var p = [];
      for (var k in applied) {
        if (hasOwn(applied, k)) a[k] = applied[k];
      }
      for (var i = 0; i < pending.length; i++) {
        var e = pending[i];
        p.push({
          id: e.id,
          role: e.role,
          fingerprint: e.fingerprint,
          status: e.status,
          reason: e.reason,
          candidateKeys: e.candidateKeys.slice(),
        });
      }
      return { applied: a, pending: p };
    }

    function getAppliedRoles() {
      return getView().applied;
    }

    function getPendingRecords() {
      return getView().pending;
    }

    /*
     * 在最新完整轨道快照上核对身份。tracks[i] 至少含 { key, name?, isPlayingTrack?, clips }；
     * key 是本次会话的运行时绑定，clips 用于结构指纹（应只在谱面版本变化时调用）。
     *  - 已绑定且轨仍在（非弹奏轨）：保持角色，并用最新结构刷新记录指纹；指纹为空的空轨保留旧值。
     *  - 已绑定但轨被删除或成为弹奏轨：解除绑定，记录转入未决（不删除旧配置）。
     *  - 未绑定记录：仅唯一候选、非弹奏轨、指纹非空且无记录争用时自动绑定；其余标 pending / missing。
     * 返回 { applied: { trackKey: role }, pending: [{ id, role, fingerprint, status, reason, candidateKeys }] }。
     */
    function reconcile(tracks) {
      lastTracks = Array.isArray(tracks) ? tracks.slice() : [];
      infoByKey = {};
      trackKeys = [];
      var i;
      for (i = 0; i < lastTracks.length; i++) {
        var t = lastTracks[i];
        if (!t || typeof t !== 'object') continue;
        var key = (t.key !== undefined && t.key !== null) ? String(t.key) : ('idx-' + i);
        if (hasOwn(infoByKey, '$' + key)) continue;
        var fp = '';
        var fpk = (t._fpKey !== undefined && t._fpKey !== null) ? '$' + String(t._fpKey) : '';
        if (fpk && hasOwn(fpCache, fpk)) {
          fp = fpCache[fpk];
        } else {
          fp = fingerprintTrack(t);
          if (fpk) {
            if (fpCacheCount >= 128) {
              fpCache = {};
              fpCacheCount = 0;
            }
            fpCache[fpk] = fp;
            fpCacheCount++;
          }
        }
        var info = {
          key: key,
          index: t.index !== undefined ? t.index : i,
          name: (t.name !== undefined && t.name !== null) ? String(t.name) : '',
          isPlayingTrack: truthy(t.isPlayingTrack),
          fingerprint: fp,
        };
        infoByKey['$' + key] = info;
        trackKeys.push(key);
      }

      var id, rec, trackInfo;
      for (id in bindings) {
        if (!hasOwn(bindings, id)) continue;
        rec = findRecordById(id);
        if (!rec) {
          delete bindings[id];
          continue;
        }
        trackInfo = infoFor(bindings[id]);
        if (!trackInfo || trackInfo.isPlayingTrack) {
          delete bindings[id];
          continue;
        }
        if (trackInfo.fingerprint) rec.fingerprint = trackInfo.fingerprint;
      }

      var candMap = candidatesByFingerprint();
      var unboundByFp = {};
      var tokens = [];
      for (i = 0; i < state.records.length; i++) {
        rec = state.records[i];
        if (hasOwn(bindings, rec.id)) continue;
        var fp = rec.fingerprint || '';
        var tok = '$' + fp;
        if (!hasOwn(unboundByFp, tok)) {
          unboundByFp[tok] = [];
          tokens.push(tok);
        }
        unboundByFp[tok].push(rec);
      }
      for (i = 0; i < tokens.length; i++) {
        var records = unboundByFp[tokens[i]];
        var fpStr = tokens[i].slice(1);
        if (!fpStr) continue;
        var cands = hasOwn(candMap, '$' + fpStr) ? candMap['$' + fpStr] : [];
        if (records.length === 1 && cands.length === 1 && !cands[0].isPlayingTrack && !keyIsBound(cands[0].key)) {
          bindings[records[0].id] = cands[0].key;
        }
      }

      rebuildView();
      return getView();
    }

    /*
     * 应用设置页「完成」时的整组选择：[{ key: runtimeTrackKey, role: 'left'|'right'|'unsplit'|'none' }]。
     * 语义为逐轨显式决定：给出角色则绑定/改角色并刷新指纹（空轨本次会话仍生效但不写持久身份）；
     * role 'none' 撤销该轨绑定并删除其记录；未出现在列表中的轨（含缺失/待确认记录）保持不变。
     * 传入 tracks 时先按最新快照 reconcile；否则沿用上次 reconcile 的轨道列表。
     */
    function applyRoles(selection, tracks) {
      if (tracks !== undefined && tracks !== null) reconcile(tracks);
      if (!Array.isArray(selection)) return getView();

      var explicitNone = {};
      var i, item, key, role, info, existing, fp, rec;
      for (i = 0; i < selection.length; i++) {
        item = selection[i];
        if (!item || typeof item !== 'object') continue;
        key = (item.key !== undefined && item.key !== null) ? String(item.key) : '';
        role = item.role;
        if (role === 'none' || role === '' || role === null || role === undefined) {
          role = 'none';
        } else if (role !== 'left' && role !== 'right' && role !== 'unsplit') {
          continue;
        }
        info = infoFor(key);
        if (!info) continue;
        if (info.isPlayingTrack) continue;
        fp = info.fingerprint || '';
        existing = boundRecordForKey(key);
        if (role === 'none') {
          explicitNone['$' + key] = true;
          if (existing) removeRecordById(existing.id);
          continue;
        }
        if (existing) {
          existing.role = role;
          if (fp) {
            existing.fingerprint = fp;
            removeUnboundRecordsByFp(fp);
          }
        } else {
          if (fp) removeUnboundRecordsByFp(fp);
          rec = { id: allocRecordId(), fingerprint: fp, role: role };
          state.records.push(rec);
          bindings[rec.id] = key;
        }
      }

      // 用户把某条未决记录的全部候选轨都明确设为不参与时，丢弃该未决记录
      var candMap = candidatesByFingerprint();
      for (i = state.records.length - 1; i >= 0; i--) {
        rec = state.records[i];
        if (hasOwn(bindings, rec.id)) continue;
        if (!rec.fingerprint) continue;
        var cands = hasOwn(candMap, '$' + rec.fingerprint) ? candMap['$' + rec.fingerprint] : [];
        if (!cands.length) continue;
        var allNone = true;
        for (var j = 0; j < cands.length; j++) {
          if (!hasOwn(explicitNone, '$' + cands[j].key)) {
            allNone = false;
            break;
          }
        }
        if (allNone) state.records.splice(i, 1);
      }

      rebuildView();
      return getView();
    }

    // 可持久化状态快照（省略本次会话临时产生、尚无指纹的记录）；settingsOverride 用于附带最新运行时设置
    function getState(settingsOverride) {
      var settings = persistSettings(settingsOverride !== undefined ? settingsOverride : state.settings);
      var records = [];
      for (var i = 0; i < state.records.length; i++) {
        var r = state.records[i];
        if (!r.fingerprint) continue;
        records.push({ id: r.id, fingerprint: r.fingerprint, role: r.role });
      }
      return { version: stateVersion, settings: settings, records: records };
    }

    function exportState(settingsOverride) {
      return encodeState(getState(settingsOverride));
    }

    return {
      reconcile: reconcile,
      applyRoles: applyRoles,
      getView: getView,
      getAppliedRoles: getAppliedRoles,
      getPendingRecords: getPendingRecords,
      getState: getState,
      exportState: exportState,
    };
  }

  return {
    STATE_VERSION: stateVersion,
    createState: createState,
    normalizeState: normalizeState,
    encodeState: encodeState,
    decodeState: decodeState,
    fingerprintTrack: fingerprintTrack,
    createRoleIdentity: createRoleIdentity,
    sha256Hex: sha256Hex,
  };
})();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = SS;
}


/* ===== score.js ===== */
'use strict';

/*
 * Arrangement 谱面只读索引（PRD 5.2）。
 *
 * 输入是与 LOM 字段同名的普通对象快照（由 max-core 从 LiveAPI 只读采集），
 * 本模块不接触 Live，只计算“按 Arrangement 回放语义会响的目标出现”。
 *
 * 约定：
 *  - track.role: 'left' | 'right' | 'unsplit' | 'none'
 *  - clip: { is_midi_clip, muted, start_time, end_time, start_marker, end_marker,
 *            looping, loop_start, loop_end, notes:[{ note_id, pitch, start_time, duration, velocity, mute }] }
 *  - 所有时间单位为四分音符拍；note.start_time 为绝对 clip 时间（0 = clip 原点）
 *  - Arrangement 位置 = clip.start_time + 该次回放在片段内的已播放拍数
 */

var SCORE_EPS = 1e-9;
var MAX_PASSES_PER_CLIP = 100000;

function numOrNaN(v) {
  var n = Number(v);
  return isFinite(n) ? n : NaN;
}

function activeRole(role) {
  return role === 'left' || role === 'right' || role === 'unsplit';
}

function truthy(v) {
  return v === true || v === 1 || v === '1';
}

function compareTargetOrder(a, b) {
  if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;
  if (a.pitch !== b.pitch) return a.pitch - b.pitch;
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

function emptyDelta() {
  return {
    clipsConsidered: 0, clipsMuted: 0, clipsNonMidi: 0, clipsInvalid: 0, clipsEmpty: 0,
    notesConsidered: 0, notesMuted: 0, notesInvalid: 0, targets: 0,
    byPitch: [], byRole: { left: 0, right: 0, unsplit: 0 },
  };
}

// 片段缓存内单个音符的目标只由这些字段、片段元数据与遍历序号决定。
function sameNoteForTargets(a, b) {
  if (a === b && !a) return true;
  if (!a || !b) return false;
  var fields = ['pitch', 'start_time', 'duration', 'velocity', 'mute', 'note_id', 'id'];
  for (var i = 0; i < fields.length; i++) {
    var av = a[fields[i]];
    var bv = b[fields[i]];
    if (av === bv) {
      // 对象型 note_id（如带 toString 的对象）可能原地改值；无法证明未变时重建该音符。
      if (av !== null && (typeof av === 'object' || typeof av === 'function')) return false;
    } else if (!(av !== av && bv !== bv)) {
      return false;
    }
  }
  return true;
}

/*
 * 计算单个 Arrangement clip 的可见目标出现（已展开片段循环、裁切与静音过滤）。
 * 不修改传入的 clip/notes。
 */
/*
 * 向 outTargets 生成一个音符的目标。返回 0=假值跳过、1=有效、2=静音、3=非法。
 * 供全量展开与按音符增量重建复用，避免两处语义漂移。
 */
function emitNoteTargets(note, ni, start, passes, ctx, outTargets, stats) {
  if (!note) return 0;
  var isf = isFinite;
  var num = Number;
  var mround = Math.round;
  var mmin = Math.min;
  var mmax = Math.max;
  var str = String;
  stats.notesConsidered++;
  var nmute = note.mute;
  if (nmute === true || nmute === 1 || nmute === '1') {
    stats.notesMuted++;
    return 2;
  }
  var pitch = num(note.pitch);
  var noteStart = num(note.start_time);
  var duration = num(note.duration);
  if (!isf(pitch) || !isf(noteStart) || !isf(duration)) {
    stats.notesInvalid++;
    return 3;
  }
  if (pitch < 0 || pitch > 127 || duration <= SCORE_EPS) {
    stats.notesInvalid++;
    return 3;
  }
  pitch = mround(pitch);
  var velRaw = num(note.velocity);
  var velocity = isf(velRaw) ? mmax(1, mmin(127, mround(velRaw))) : 100;
  var noteKey = (note.note_id !== undefined && note.note_id !== null)
    ? str(note.note_id)
    : ((note.id !== undefined && note.id !== null) ? str(note.id) : str(ni));

  for (var pi = 0; pi < passes.length; pi++) {
    var pass = passes[pi];
    var passLen = pass.e1 - pass.e0;
    var local = noteStart - pass.clipStart;
    // 只在本次回放覆盖的片段内起音的目标会触发（[clipStart, clipStart+passLen)）
    if (local < -SCORE_EPS || local >= passLen - SCORE_EPS) continue;
    var endLocal = mmin(local + duration, passLen);
    if (endLocal <= local + SCORE_EPS) continue;
    var onsetBeat = start + pass.e0 + local;
    var endBeat = start + pass.e0 + endLocal;
    var id = ctx.trackKey + '/' + ctx.clipKey + '/' + noteKey + '/' + pi;
    outTargets.push({
      id: id,
      role: ctx.role,
      trackKey: ctx.trackKey,
      trackIndex: ctx.trackIndex,
      trackName: ctx.trackName,
      clipKey: ctx.clipKey,
      noteId: noteKey,
      passIndex: pi,
      pitch: pitch,
      velocity: velocity,
      onsetBeat: onsetBeat,
      endBeat: endBeat,
      duration: endBeat - onsetBeat,
    });
    stats.targets++;
    stats.byRole[ctx.role]++;
    stats.byPitch[pitch] = (stats.byPitch[pitch] || 0) + 1;
  }
  return 1;
}

function unfoldClip(clip, ctx, outTargets, stats, cacheOut) {
  var isf = isFinite;
  var num = Number;
  var mround = Math.round;
  var mmin = Math.min;
  var mmax = Math.max;
  var str = String;
  if (!stats.byPitch) stats.byPitch = [];
  if (!clip) return;
  if (clip.is_midi_clip === 0 || clip.is_midi_clip === false) {
    stats.clipsNonMidi++;
    return;
  }
  if (clip.muted === true || clip.muted === 1 || clip.muted === '1') {
    stats.clipsMuted++;
    return;
  }

  var start = num(clip.start_time);
  var end = num(clip.end_time);
  var startMarker = num(clip.start_marker);
  var endMarker = num(clip.end_marker);
  if (!isf(start) || !isf(end) || !isf(startMarker) || !isf(endMarker)) {
    stats.clipsInvalid++;
    return;
  }
  if (startMarker < 0) startMarker = 0; // 防御：正常 LOM 不会给出负 marker
  var span = end - start;
  if (!(span > SCORE_EPS)) {
    stats.clipsEmpty++;
    return;
  }

  var looping = clip.looping === true || clip.looping === 1 || clip.looping === '1';
  var loopStart = num(clip.loop_start);
  var loopEnd = num(clip.loop_end);
  var validLoop = looping && isf(loopStart) && isf(loopEnd)
    && loopEnd - loopStart > SCORE_EPS
    && loopEnd - startMarker > SCORE_EPS;

  // 每次回放的映射：elapsed ∈ [e0, e1) → clip 时间 ∈ [clipStart, clipStart + (e1-e0))
  var passes = [];
  if (validLoop) {
    var firstLen = Math.min(loopEnd - startMarker, span);
    if (firstLen > SCORE_EPS) {
      passes.push({ clipStart: startMarker, e0: 0, e1: firstLen });
    }
    var loopLen = loopEnd - loopStart;
    var e0 = loopEnd - startMarker;
    var guard = 0;
    while (e0 < span - SCORE_EPS && guard < MAX_PASSES_PER_CLIP) {
      var e1 = Math.min(e0 + loopLen, span);
      if (e1 > e0 + SCORE_EPS) {
        passes.push({ clipStart: loopStart, e0: e0, e1: e1 });
      }
      e0 += loopLen;
      guard++;
    }
  } else {
    var contentLen = Math.min(endMarker - startMarker, span);
    if (contentLen > SCORE_EPS) {
      passes.push({ clipStart: startMarker, e0: 0, e1: contentLen });
    }
  }
  if (!passes.length) {
    stats.clipsEmpty++;
    return;
  }

  var notes = clip.notes || [];
  stats.clipsConsidered++;
  if (cacheOut) {
    cacheOut.start = start;
    cacheOut.passes = passes;
    cacheOut.groupOffsets = new Uint32Array(notes.length + 1);
    cacheOut.noteStatus = new Uint8Array(notes.length);
    cacheOut.groupedTargets = [];
  }
  for (var ni = 0; ni < notes.length; ni++) {
    var before = outTargets.length;
    var status = emitNoteTargets(notes[ni], ni, start, passes, ctx, outTargets, stats);
    if (cacheOut) {
      cacheOut.noteStatus[ni] = status;
      for (var gi = before; gi < outTargets.length; gi++) cacheOut.groupedTargets.push(outTargets[gi]);
      cacheOut.groupOffsets[ni + 1] = cacheOut.groupedTargets.length;
    }
  }
}

/*
 * 同一片段元数据/角色/顺序不变、音符数组等长时，只重建真正变化的音符：
 * 未变音符复用原目标对象，避免单音编辑重建整段 25k 目标造成调度前额外阻塞。
 * 任何结构不匹配都返回 null，由调用方退回完整 unfoldClip（不改变正确性边界）。
 */
function patchClipTargets(clip, ent, ctx) {
  var notes = clip.notes || [];
  var oldNotes = ent.notes;
  if (!Array.isArray(notes) || !oldNotes || notes.length !== oldNotes.length) return null;
  if (!ent.delta || !ent.passes || !ent.groupOffsets || !ent.groupedTargets || !ent.noteStatus) return null;
  if (ent.groupOffsets.length !== notes.length + 1 || ent.noteStatus.length !== notes.length) return null;

  var grouped = [];
  var offsets = new Uint32Array(notes.length + 1);
  var statuses = new Uint8Array(notes.length);
  var tempStats = {
    notesConsidered: 0, notesMuted: 0, notesInvalid: 0, targets: 0,
    byPitch: [], byRole: { left: 0, right: 0, unsplit: 0 },
  };
  for (var i = 0; i < notes.length; i++) {
    if (sameNoteForTargets(oldNotes[i], notes[i])) {
      var from = ent.groupOffsets[i];
      var to = ent.groupOffsets[i + 1];
      for (var j = from; j < to; j++) grouped.push(ent.groupedTargets[j]);
      statuses[i] = ent.noteStatus[i];
    } else {
      statuses[i] = emitNoteTargets(notes[i], i, ent.start, ent.passes, ctx, grouped, tempStats);
    }
    offsets[i + 1] = grouped.length;
  }

  var delta = emptyDelta();
  delta.clipsConsidered = ent.delta.clipsConsidered;
  delta.clipsMuted = ent.delta.clipsMuted;
  delta.clipsNonMidi = ent.delta.clipsNonMidi;
  delta.clipsInvalid = ent.delta.clipsInvalid;
  delta.clipsEmpty = ent.delta.clipsEmpty;
  for (var k = 0; k < notes.length; k++) {
    var status = statuses[k];
    if (status === 0) continue;
    delta.notesConsidered++;
    if (status === 2) { delta.notesMuted++; continue; }
    if (status === 3) { delta.notesInvalid++; continue; }
    var count = offsets[k + 1] - offsets[k];
    if (count > 0) {
      var first = grouped[offsets[k]];
      delta.targets += count;
      delta.byRole[ctx.role] += count;
      delta.byPitch[first.pitch] = (delta.byPitch[first.pitch] || 0) + count;
    }
  }
  var part = grouped.slice();
  part.sort(compareTargetOrder);
  return {
    targets: part,
    delta: delta,
    start: ent.start,
    passes: ent.passes,
    groupOffsets: offsets,
    noteStatus: statuses,
    groupedTargets: grouped,
  };
}

/*
 * 构建只读目标索引。
 * snapshot: { tracks: [ { index, name, key?, role, isPlayingTrack?, clips: [...] } ] }
 * 返回 { targets, counts, issues }
 */
function buildArrangementTargets(snapshot, settings, prevCache) {
  var tracks = (snapshot && snapshot.tracks) || [];
  var isArr = Array.isArray;
  var str = String;
  var issues = [];
  var parts = [];
  var nextCache = {};
  var prev = prevCache || null;
  var stats = {
    tracksSeen: tracks.length,
    tracksActive: 0,
    clipsTotal: 0,
    clipsConsidered: 0,
    clipsMuted: 0,
    clipsNonMidi: 0,
    clipsInvalid: 0,
    clipsEmpty: 0,
    notesConsidered: 0,
    notesMuted: 0,
    notesInvalid: 0,
    targets: 0,
    belowRange: 0,
    aboveRange: 0,
    byPitch: [],
    byRole: { left: 0, right: 0, unsplit: 0 },
  };

  for (var ti = 0; ti < tracks.length; ti++) {
    var track = tracks[ti];
    if (!track) continue;
    // 只有 ScoreSync 生成的快照声明 notes 数组不可变（变化时换新数组）才复用片段缓存；
    // 调用方手工传入并可原地修改的快照始终全量重建，避免遗漏原地编辑。
    var cacheableTrack = track._snapshotImmutable === true;
    var role = track.role;
    if (!activeRole(role)) continue; // 不参与 / 未注册
    if (truthy(track.isPlayingTrack)) {
      // PRD 5.1.2 / 5.2.2：弹奏轨自身不能被指定为谱面轨
      issues.push({ type: 'playing_track_role', trackIndex: ti, trackName: track.name || '' });
      continue;
    }
    stats.tracksActive++;
    var clips = track.clips || [];
    var trackKey = (track.key !== undefined && track.key !== null) ? str(track.key) : str(ti);
    var trackName = track.name || '';
    for (var ci = 0; ci < clips.length; ci++) {
      var clip = clips[ci];
      if (!clip) continue;
      stats.clipsTotal++;
      var clipKey = (clip.key !== undefined && clip.key !== null) ? str(clip.key) : str(ci);
      var cacheKey = trackKey + '\u0000' + clipKey;
      var metaKey = [clip.is_midi_clip, clip.muted, clip.start_time, clip.end_time,
        clip.start_marker, clip.end_marker, clip.looping, clip.loop_start, clip.loop_end].join('|');
      var ent = cacheableTrack && prev && Object.prototype.hasOwnProperty.call(prev, cacheKey) ? prev[cacheKey] : null;
      var sameClip = !!(ent && ent.metaKey === metaKey
        && ent.trackIndex === ti && ent.trackName === trackName && ent.role === role
        && ent.trackKey === trackKey && ent.clipKey === clipKey);
      var reuse = !!(sameClip && ent.notes === clip.notes);
      var part, delta;
      if (reuse) {
        part = ent.targets;
        delta = ent.delta;
        nextCache[cacheKey] = ent;
      } else if (sameClip && cacheableTrack) {
        var clipCtx = {
          trackIndex: ti, trackName: trackName, trackKey: trackKey, clipKey: clipKey, role: role,
        };
        var patched = patchClipTargets(clip, ent, clipCtx);
        if (patched) {
          part = patched.targets;
          delta = patched.delta;
          nextCache[cacheKey] = {
            notes: clip.notes, metaKey: metaKey, trackIndex: ti, trackName: trackName,
            role: role, trackKey: trackKey, clipKey: clipKey, targets: part, delta: delta,
            start: patched.start, passes: patched.passes,
            groupOffsets: patched.groupOffsets, noteStatus: patched.noteStatus,
            groupedTargets: patched.groupedTargets,
          };
        } else {
          part = [];
          delta = emptyDelta();
          var patchCache = {};
          unfoldClip(clip, clipCtx, part, delta, patchCache);
          part.sort(compareTargetOrder);
          patchCache.notes = clip.notes; patchCache.metaKey = metaKey;
          patchCache.trackIndex = ti; patchCache.trackName = trackName; patchCache.role = role;
          patchCache.trackKey = trackKey; patchCache.clipKey = clipKey;
          patchCache.targets = part; patchCache.delta = delta;
          nextCache[cacheKey] = patchCache;
        }
      } else {
        part = [];
        delta = emptyDelta();
        var cacheData = cacheableTrack ? {} : null;
        unfoldClip(clip, {
          trackIndex: ti,
          trackName: trackName,
          trackKey: trackKey,
          clipKey: clipKey,
          role: role,
        }, part, delta, cacheData);
        part.sort(compareTargetOrder);
        if (cacheableTrack) {
          cacheData.notes = clip.notes; cacheData.metaKey = metaKey;
          cacheData.trackIndex = ti; cacheData.trackName = trackName; cacheData.role = role;
          cacheData.trackKey = trackKey; cacheData.clipKey = clipKey;
          cacheData.targets = part; cacheData.delta = delta;
          nextCache[cacheKey] = cacheData;
        }
      }
      parts.push(part);
      stats.clipsConsidered += delta.clipsConsidered;
      stats.clipsMuted += delta.clipsMuted;
      stats.clipsNonMidi += delta.clipsNonMidi;
      stats.clipsInvalid += delta.clipsInvalid;
      stats.clipsEmpty += delta.clipsEmpty;
      stats.notesConsidered += delta.notesConsidered;
      stats.notesMuted += delta.notesMuted;
      stats.notesInvalid += delta.notesInvalid;
      stats.targets += delta.targets;
      stats.byRole.left += delta.byRole.left;
      stats.byRole.right += delta.byRole.right;
      stats.byRole.unsplit += delta.byRole.unsplit;
      for (var dp = 0; dp < 128; dp++) {
        if (delta.byPitch[dp]) stats.byPitch[dp] = (stats.byPitch[dp] || 0) + delta.byPitch[dp];
      }
    }
  }

  var total = 0;
  for (var pi = 0; pi < parts.length; pi++) total += parts[pi].length;
  var targets = new Array(total);
  var to = 0;
  for (var pj = 0; pj < parts.length; pj++) {
    var pa = parts[pj];
    for (var pk = 0; pk < pa.length; pk++) targets[to++] = pa[pk];
  }
  targets.sort(compareTargetOrder);

  updateRangeCounts(stats, settings);
  var result = { targets: targets, counts: stats, issues: issues };
  // 未改片段的目标对象与统计增量可复用；非枚举，不改变现有返回结构/序列化。
  try {
    Object.defineProperty(result, '_cache', {
      value: nextCache, enumerable: false, configurable: true, writable: true,
    });
  } catch (e) {
    result._cache = nextCache;
  }
  return result;
}

// 调用方传入归一化设置。切换键数只访问 MIDI 音高桶，无需重读谱面或重建索引。
function updateRangeCounts(stats, settings) {
  var low = settings && settings.lowKey === 21 ? 21 : 36;
  var size = settings && settings.keyboardSize;
  var end = low + (size === 61 || size === 88 ? size : 49);
  stats.belowRange = 0;
  stats.aboveRange = 0;
  for (var i = 0; i < low; i++) stats.belowRange += stats.byPitch[i] || 0;
  for (var j = end; j < 128; j++) stats.aboveRange += stats.byPitch[j] || 0;
}

function countTargetsByRole(targets, role) {
  var n = 0;
  for (var i = 0; i < targets.length; i++) if (targets[i].role === role) n++;
  return n;
}

// 只保留当前手部模式可见的角色（用于瀑布/判定候选）
function filterVisibleTargets(targets, policy) {
  var out = [];
  for (var i = 0; i < targets.length; i++) {
    if (policy.visibleRoles.indexOf(targets[i].role) >= 0) out.push(targets[i]);
  }
  return out;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    buildArrangementTargets: buildArrangementTargets,
    updateRangeCounts: updateRangeCounts,
    unfoldClip: unfoldClip,
    countTargetsByRole: countTargetsByRole,
    filterVisibleTargets: filterVisibleTargets,
  };
}


/* ===== target-index.js ===== */
'use strict';

/*
 * 练琴只读目标索引与窗口查询（PRD2 §4.3 / §5.2 / §7.2「窗口查询」）。
 *
 * 输入是 score.buildArrangementTargets 产出的普通目标对象数组（由上层只读采集），
 * 本模块不接触 Live/Max/Node，不修改传入数组或目标对象。它是纯查询结构：
 * 只返回目标引用或显示用出现（occurrence）快照，不产生、不调度任何 MIDI 事件。
 *
 * 目标字段（至少使用）：id、pitch、role、velocity、onsetBeat、endBeat。
 * 约定：Arrangement 循环按左闭右开 [loopStart, loopEnd) 处理，跨右边界的目标
 * 在循环右边界裁断；循环预览产生的未来轮次只是视觉副本（isPreviewCopy=true），
 * 调用方不得把它们当作真实起音去发声或判定。经过区跨越循环左边界时补出的
 * 上一轮副本（roundIndex<0）同样只是视觉副本，isPreviewCopy=true。
 *
 * 查询结构：
 *  - targets：按 onsetBeat、pitch、id 稳定排序后的目标引用数组（不改写对象）；
 *  - 起音前缀 + 静态线段树保存每个区间的最大结束拍，区间重叠查询沿
 *    「最大结束拍 > 窗口起点」剪枝，复杂度 O(log n + k) 量级，不遍历全曲；
 *  - 每个音高另有按起音排序的桶，queryPitchRange 只二分目标音高桶（含端点）；
 *  - 单次查询的访问计数记录在 stats 中，供性能回归核对（不承诺绝对耗时）。
 *
 * 边界口径（与旧 view-model 的循环预览一致）：
 *  - 循环启用且 currentBeat ∈ [loopStart, loopEnd)（容差 1e-9）才展开未来轮次；
 *    循环起音在 [loopStart, loopEnd) 内（容差 1e-9），右边界开区间；
 *  - 循环内目标的结束拍先裁到 loopEnd，再按轮次平移；
 *  - 起音在循环右边界的目标不属于该循环内容；起音在循环之前、仍在持续的长音
 *    不凭空展开（折返后不再出现）。若调用方持有调度器确认仍真实发声的循环前
 *    目标，可通过 loop.carry（目标 id 数组，或 {id:true} 映射）传入；只有这些
 *    目标会在本轮保留裁到 loopEnd 的真实尾音，且不产生未来副本。
 */

var TI_EPS = 1e-9;
var TI_DEFAULT_MAX_ROUNDS = 256;
var TI_PITCH_KEYS = [];
for (var TI_PK = 0; TI_PK < 128; TI_PK++) TI_PITCH_KEYS[TI_PK] = 'p' + TI_PK;

function tiTruthy(v) {
  return v === true || v === 1 || v === '1';
}

function tiPickNumber(a, b) {
  if (a !== undefined && a !== null) {
    var na = Number(a);
    if (isFinite(na)) return na;
  }
  if (b !== undefined && b !== null) {
    var nb = Number(b);
    if (isFinite(nb)) return nb;
  }
  return NaN;
}

function tiLowerBound(list, value) {
  var lo = 0;
  var hi = list.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (list[mid].onsetBeat < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function tiUpperBound(list, value) {
  var lo = 0;
  var hi = list.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (list[mid].onsetBeat <= value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/*
 * 归一化循环参数，兼容两种调用形态：
 *   { enabled, start, end }  旧 view-model 形状
 *   { loop, loopStart, loopEnd }  transport 形状
 * 另支持 loop.carry / loop.carryIds 表示真实仍在持续的循环前目标 id。
 */
function tiNormalizeLoop(loop) {
  var out = { enabled: false, start: 0, end: 0, len: 0, carry: null };
  if (!loop || typeof loop !== 'object') return out;
  var enabled = tiTruthy(loop.enabled) || tiTruthy(loop.loop) || tiTruthy(loop.isLooping);
  if (!enabled) return out;
  var start = tiPickNumber(loop.start, loop.loopStart);
  var end = tiPickNumber(loop.end, loop.loopEnd);
  if (!isFinite(start) || !isFinite(end)) return out;
  var len = end - start;
  if (!(len > TI_EPS)) return out;
  out.enabled = true;
  out.start = start;
  out.end = end;
  out.len = len;
  if (loop.carry !== undefined) out.carry = loop.carry;
  else if (loop.carryIds !== undefined) out.carry = loop.carryIds;
  return out;
}

function tiNewStats() {
  return {
    overlapQueries: 0,
    pitchQueries: 0,
    displayQueries: 0,
    lowerBoundCalls: 0,
    treeNodesVisited: 0,
    targetsScanned: 0,
    occurrencesReturned: 0,
  };
}

function tiOccurrence(target, roundIndex, onsetBeat, endBeat, baseEndBeat) {
  var copy = roundIndex !== 0;
  return {
    id: target.id,
    visualId: copy ? String(target.id) + '@r' + roundIndex : target.id,
    pitch: target.pitch,
    role: target.role,
    velocity: target.velocity,
    onsetBeat: onsetBeat,
    endBeat: endBeat,
    isPreviewCopy: copy,
    roundIndex: roundIndex,
    baseOnsetBeat: target.onsetBeat,
    baseEndBeat: baseEndBeat,
  };
}

function tiCompareEntry(a, b) {
  if (a.onset !== b.onset) return a.onset - b.onset;
  if (a.pitch !== b.pitch) return a.pitch - b.pitch;
  if (a.idVal !== b.idVal) return a.idVal < b.idVal ? -1 : 1;
  if (a.round !== b.round) return a.round - b.round;
  return a.seq - b.seq;
}

/*
 * 构造函数（可带或不带 new）。targets 缺省/非法时得到空索引。
 * options.maxRounds：单次循环查询最多展开的轮次数（含当前轮），默认 256；
 * 极小循环的预览展开受此上限约束，触发时结果 truncated=true。
 */
function TargetIndex(targets, options) {
  if (!(this instanceof TargetIndex)) return new TargetIndex(targets, options);
  options = options || {};
  var maxRounds = Number(options.maxRounds);
  if (!isFinite(maxRounds) || maxRounds < 1) maxRounds = TI_DEFAULT_MAX_ROUNDS;
  this.maxRounds = Math.floor(maxRounds);
  this.stats = tiNewStats();
  this._size = 1;
  this._maxEnd = [-Infinity, -Infinity];
  this._pitchLists = Object.create(null);
  this._byId = Object.create(null);
  this.targets = [];
  this.count = 0;
  this.skipped = 0;
  this._build(targets);
}

TargetIndex.prototype._build = function (targets) {
  var list = (targets && typeof targets.length === 'number') ? targets : [];
  var num = Number;
  var isf = isFinite;
  var str = String;
  var sorted = new Array(list.length);
  var endVals = new Array(list.length);
  var pitchVals = new Array(list.length);
  var kept = 0;
  var skipped = 0;
  // 快路径：上游 buildArrangementTargets 与 visibleTargets 过滤都保持
  // (onsetBeat, pitch, id) 升序。已有序时无需为每个目标建行对象再排序；
  // 乱序/非法输入仍走原排序路径，语义一致。
  var ordered = true;
  var prevOnset = 0;
  var prevPitch = 0;
  var prevId = null;
  var havePrev = false;
  for (var i = 0; i < list.length; i++) {
    var t = list[i];
    if (!t || typeof t !== 'object') { skipped++; continue; }
    var onset = num(t.onsetBeat);
    var end = num(t.endBeat);
    var pitch = num(t.pitch);
    if (!isf(onset) || !isf(end) || !isf(pitch)) { skipped++; continue; }
    if (ordered && havePrev) {
      if (onset < prevOnset) ordered = false;
      else if (onset === prevOnset) {
        if (pitch < prevPitch) ordered = false;
        else if (pitch === prevPitch) {
          var idVal = t.id;
          if (idVal !== prevId && !(idVal > prevId)) ordered = false;
        }
      }
    }
    sorted[kept] = t;
    endVals[kept] = end;
    pitchVals[kept] = pitch;
    kept++;
    havePrev = true;
    prevOnset = onset;
    prevPitch = pitch;
    prevId = t.id;
  }
  sorted.length = kept;
  endVals.length = kept;
  pitchVals.length = kept;
  if (!ordered) {
    var rows = [];
    for (var ri = 0; ri < list.length; ri++) {
      var rt = list[ri];
      if (!rt || typeof rt !== 'object') continue;
      var ro = num(rt.onsetBeat);
      var re = num(rt.endBeat);
      var rp = num(rt.pitch);
      if (!isf(ro) || !isf(re) || !isf(rp)) continue;
      rows.push({ t: rt, order: ri, onset: ro, end: re, pitch: rp, idVal: rt.id });
    }
    rows.sort(function (a, b) {
      if (a.onset !== b.onset) return a.onset - b.onset;
      if (a.pitch !== b.pitch) return a.pitch - b.pitch;
      if (a.idVal !== b.idVal) return a.idVal < b.idVal ? -1 : 1;
      return a.order - b.order;
    });
    sorted = new Array(rows.length);
    endVals = new Array(rows.length);
    pitchVals = new Array(rows.length);
    for (var rj = 0; rj < rows.length; rj++) {
      sorted[rj] = rows[rj].t;
      endVals[rj] = rows[rj].end;
      pitchVals[rj] = rows[rj].pitch;
    }
  }
  var n = sorted.length;
  var size = 1;
  while (size < n) size <<= 1;
  var maxEnd = new Array(size * 2);
  maxEnd.fill(-Infinity);
  for (var j = 0; j < n; j++) {
    maxEnd[size + j] = endVals[j];
  }
  for (var node = size - 1; node >= 1; node--) {
    var left = maxEnd[node * 2];
    var right = maxEnd[node * 2 + 1];
    maxEnd[node] = left > right ? left : right;
  }

  var pitchLists = Object.create(null);
  var byId = Object.create(null);
  // 音高键预先建表，避免对每个目标反复拼字符串。
  var pitchKeys = TI_PITCH_KEYS;
  for (var q = 0; q < n; q++) {
    var item = sorted[q];
    var pv = pitchVals[q];
    var pkey = (pv >= 0 && pv <= 127 && (pv | 0) === pv)
      ? pitchKeys[pv] : ('p' + str(pv));
    var bucket = pitchLists[pkey];
    if (!bucket) { bucket = []; pitchLists[pkey] = bucket; }
    bucket[bucket.length] = item;
    var idKey = item.id;
    if (byId[idKey] === undefined) byId[idKey] = item;
  }

  this.targets = sorted;
  this.count = n;
  this.skipped = skipped;
  this._size = size;
  this._maxEnd = maxEnd;
  this._pitchLists = pitchLists;
  this._byId = byId;
};

TargetIndex.prototype.resetStats = function () {
  var s = this.stats;
  s.overlapQueries = 0;
  s.pitchQueries = 0;
  s.displayQueries = 0;
  s.lowerBoundCalls = 0;
  s.treeNodesVisited = 0;
  s.targetsScanned = 0;
  s.occurrencesReturned = 0;
  return s;
};

/*
 * 第一个 onsetBeat >= onset 的目标下标（即 lower_bound）；不存在返回 count。
 * NaN 按 0 处理；±Infinity 分别得到 0 / count。
 */
TargetIndex.prototype.lowerBound = function (onset) {
  this.stats.lowerBoundCalls++;
  var v = Number(onset);
  if (isNaN(v)) return 0;
  return tiLowerBound(this.targets, v);
};

/*
 * 按稳定顺序（onsetBeat、pitch、id，再按输入顺序）取目标引用。
 * 未命中返回 null。
 */
TargetIndex.prototype.getById = function (id) {
  var t = this._byId[String(id)];
  return t === undefined ? null : t;
};

/*
 * 区间重叠查询：返回满足 onsetBeat < endBeat && endBeat > startBeat 的目标引用，
 * 按 onsetBeat、pitch、id 稳定排序（与 targets 顺序一致）。不返回副本。
 */
TargetIndex.prototype.queryOverlaps = function (startBeat, endBeat) {
  this.stats.overlapQueries++;
  var out = [];
  var start = Number(startBeat);
  var end = Number(endBeat);
  if (!isFinite(start) || !isFinite(end) || !(end > start)) return out;
  // 按起音排序：onset >= end 的目标不可能满足 onset < end，直接二分上界。
  var qr = tiLowerBound(this.targets, end);
  this._collectOverlaps(0, qr, start, end, out);
  return out;
};

/*
 * 线段树剪枝的区间报告。索引范围 [ql, qr) 已按起音排序，onsetBeat < endBeat
 * 由调用方保证其范围上界；这里仍逐个用完整条件复核。结果按索引升序写入 out。
 */
TargetIndex.prototype._collectOverlaps = function (ql, qr, startBeat, endBeat, out) {
  var targets = this.targets;
  var maxEnd = this._maxEnd;
  var size = this._size;
  var stats = this.stats;
  if (ql < 0) ql = 0;
  if (qr > targets.length) qr = targets.length;
  if (!(ql < qr)) return;
  function report(node, lo, hi) {
    if (hi <= ql || qr <= lo) return;
    if (!(maxEnd[node] > startBeat)) return;
    if (hi - lo === 1) {
      stats.targetsScanned++;
      var t = targets[lo];
      if (t && t.onsetBeat < endBeat && t.endBeat > startBeat) out.push(t);
      return;
    }
    stats.treeNodesVisited++;
    var mid = (lo + hi) >> 1;
    report(node * 2, lo, mid);
    report(node * 2 + 1, mid, hi);
  }
  report(1, 0, size);
};

/*
 * 音高 + 起音范围查询（两端均包含）：onsetMin <= onsetBeat <= onsetMax。
 * 返回按 onsetBeat、pitch、id 稳定排序的目标引用；仅二分目标音高桶。
 */
TargetIndex.prototype.queryPitchRange = function (pitch, onsetMin, onsetMax) {
  this.stats.pitchQueries++;
  var out = [];
  var p = Number(pitch);
  if (!isFinite(p)) return out;
  var min = Number(onsetMin);
  var max = Number(onsetMax);
  if (isNaN(min) || isNaN(max) || min > max) return out;
  var list = this._pitchLists['p' + String(p)];
  if (!list) return out;
  var left = tiLowerBound(list, min);
  var right = tiUpperBound(list, max);
  for (var i = left; i < right; i++) {
    this.stats.targetsScanned++;
    out.push(list[i]);
  }
  return out;
};

/*
 * 可见窗口查询（显示用，不产生任何 MIDI 事件）。
 *
 * queryDisplay(currentBeat, previewBeats, loop, options) →
 *   { occurrences, loopActive, loopInfo, loopMarkers, truncated }
 *
 * - options.pastBeats：可选的经过区拍数（默认 0）。窗口左界变为
 *   windowStart = currentBeat - pastBeats；所有轮次都要求与 [windowStart, previewEnd) 相交。
 * - 非循环/preview 窗口为 [windowStart, previewEnd)：
 *   返回 window 内有交叠的目标出现（跨入窗口的长音保留原始 onsetBeat，由 UI 裁剪）。
 * - 循环启用且 currentBeat ∈ [loopStart, loopEnd)：
 *   · 当前轮（roundIndex=0, isPreviewCopy=false）：循环内起音且尚未结束的目标，
 *     跨右边界时 endBeat 裁到 loopEnd（baseEndBeat=裁断后的值）；
 *   · 后续轮（roundIndex=r≥1, isPreviewCopy=true）：同一内容平移 r × 循环长度，
 *     仍在 [windowStart, previewEnd) 内可见的每个出现；起音恰在 previewEnd
 *     或跨右边界被裁断的轮次不显示；
 *     visualId：当前轮为目标 id，副本为 id + '@r' + roundIndex；
 *   · 上一轮视觉副本（roundIndex=-k<0, isPreviewCopy=true）：仅当
 *     windowStart < loopStart - 1e-9 时可能需要，轮数 k 由跨界宽度
 *     (loopStart - windowStart)/循环长度 决定；每个负轮用窗口平移 + 最大结束拍树
 *     只查与窗口相交的基准目标，不线性扫描整个循环区；
 *   · loop.carry 给出的循环前目标只保留当前仍持续的尾音（裁到 loopEnd），
 *     不产生未来副本；不传 carry 时循环前起音的长音不显示，避免折返后凭空续上；
 *   · loopMarkers：落在 [currentBeat, previewEnd] 内的折返线
 *     { beat: loopEnd + k×len, round: k, nextBeat: loopStart + k×len }；
 *   · loopInfo：{ start, end, length }。
 * - occurrences 按有效 onsetBeat、pitch、id、roundIndex 稳定排序。
 * - previewBeats 非正/非法按 8 处理（与旧 view-model 一致）；currentBeat 非法返回空。
 * - truncated=true 表示极小循环触发 maxRounds 上限，后续轮次/折返线被截断。
 * - stats.targetsScanned 包含当前轮、未来轮和上一轮副本查询的所有叶检查；
 *   stats.treeNodesVisited 包含这些查询访问的线段树内部节点。
 */
TargetIndex.prototype.queryDisplay = function (currentBeat, previewBeats, loop, options) {
  this.stats.displayQueries++;
  var cb = Number(currentBeat);
  var pb = Number(previewBeats);
  var empty = {
    occurrences: [],
    loopActive: false,
    loopInfo: null,
    loopMarkers: [],
    truncated: false,
  };
  if (!isFinite(cb)) return empty;
  if (!isFinite(pb) || pb <= 0) pb = 8;
  var pastBeats = options && isFinite(Number(options.pastBeats)) && Number(options.pastBeats) > 0
    ? Number(options.pastBeats) : 0;
  var windowStart = cb - pastBeats;
  var previewEnd = cb + pb;
  var lp = tiNormalizeLoop(loop);
  var loopActive = lp.enabled && cb >= lp.start - TI_EPS && cb < lp.end - TI_EPS;
  var targets = this.targets;

  if (!loopActive) {
    var picked = [];
    var upper = tiLowerBound(targets, previewEnd);
    this._collectOverlaps(0, upper, windowStart, previewEnd, picked);
    var plain = new Array(picked.length);
    for (var i = 0; i < picked.length; i++) {
      var pt = picked[i];
      plain[i] = tiOccurrence(pt, 0, pt.onsetBeat, pt.endBeat, pt.endBeat);
    }
    this.stats.occurrencesReturned += plain.length;
    return {
      occurrences: plain,
      loopActive: false,
      loopInfo: null,
      loopMarkers: [],
      truncated: false,
    };
  }

  var loopStart = lp.start;
  var loopEnd = lp.end;
  var len = lp.len;
  var entries = [];
  var seq = 0;
  var truncated = false;
  var ctx = this;

  function add(target, round, onset, end, baseEnd) {
    entries.push({
      onset: onset,
      pitch: Number(target.pitch),
      idVal: target.id,
      round: round,
      seq: seq++,
      occ: tiOccurrence(target, round, onset, end, baseEnd),
    });
  }

  // 当前轮（及经过区下界以后）：循环内起音、与 [windowStart, previewEnd) 交叠的目标。
  // windowStart = cb - pastBeats；UI 用经过区呈现线下渐隐的过去音。没有 pastBeats 时与原行为一致。
  var upper0 = loopEnd - TI_EPS;
  if (previewEnd < upper0) upper0 = previewEnd;
  var first = tiLowerBound(targets, loopStart - TI_EPS);
  var after = tiLowerBound(targets, upper0);
  if (after > first) {
    var currentTargets = [];
    ctx._collectOverlaps(first, after, windowStart, upper0, currentTargets);
    for (var a = 0; a < currentTargets.length; a++) {
      var ct = currentTargets[a];
      var cBaseEnd = ct.endBeat < loopEnd ? ct.endBeat : loopEnd;
      if (!(cBaseEnd > ct.onsetBeat + TI_EPS)) continue;
      if (!(cBaseEnd > windowStart + TI_EPS)) continue;
      if (!(ct.onsetBeat < previewEnd - TI_EPS)) continue;
      add(ct, 0, ct.onsetBeat, cBaseEnd, cBaseEnd);
    }
  }

  // 未来轮：previewEnd 必须越过 loopEnd，且 baseOnset + len < previewEnd。
  if (previewEnd > loopEnd + TI_EPS) {
    var futureLimit = previewEnd - len - TI_EPS;
    if (futureLimit > loopEnd - TI_EPS) futureLimit = loopEnd - TI_EPS;
    if (futureLimit > loopStart - TI_EPS) {
      var f0 = tiLowerBound(targets, loopStart - TI_EPS);
      var f1 = tiLowerBound(targets, futureLimit);
      for (var fi = f0; fi < f1; fi++) {
        var ft = targets[fi];
        ctx.stats.targetsScanned++;
        var fBaseEnd = ft.endBeat < loopEnd ? ft.endBeat : loopEnd;
        if (!(fBaseEnd > ft.onsetBeat + TI_EPS)) continue;
        for (var r = 1; ; r++) {
          var vOnset = ft.onsetBeat + r * len;
          if (vOnset >= previewEnd - TI_EPS) break;
          if (r >= ctx.maxRounds) { truncated = true; break; }
          var vEnd = fBaseEnd + r * len;
          if (!(vEnd > windowStart + TI_EPS)) continue;
          add(ft, r, vOnset, vEnd, fBaseEnd);
        }
      }
    }
  }

  // 经过区跨越循环左边界时，补上上一轮视觉副本（r<0）。
  // 只在窗口确实伸到 loopStart 之前（cross > EPS）才可能需要；轮数由跨界宽度/len 决定。
  // 对每个负轮把窗口平移回基准时间，只在 [loopStart, loopEnd) 内用最大结束拍树查
  // 真正与窗口相交的基准目标，避免对整个循环区做线性扫描。
  if (pastBeats > 0) {
    var cross = loopStart - windowStart;
    if (cross > TI_EPS) {
      var pastRounds = Math.ceil((cross - TI_EPS) / len);
      if (pastRounds > this.maxRounds) pastRounds = this.maxRounds;
      if (pastRounds > 0) {
        var pFirst = tiLowerBound(targets, loopStart - TI_EPS);
        for (var pk = 1; pk <= pastRounds; pk++) {
          var pkLen = pk * len;
          var baseWinStart = windowStart + pkLen;
          var baseWinEnd = previewEnd + pkLen;
          // 结束拍被裁到 loopEnd 后仍须 > baseWinStart + EPS；若基准窗口起点已到
          // loopEnd 之后，本轮不可能有交集。
          if (!(baseWinStart < loopEnd - TI_EPS)) continue;
          var pUpper = loopEnd - TI_EPS;
          if (baseWinEnd - TI_EPS < pUpper) pUpper = baseWinEnd - TI_EPS;
          var pQr = tiLowerBound(targets, pUpper);
          if (pQr <= pFirst) continue;
          var pastTargets = [];
          ctx._collectOverlaps(pFirst, pQr, baseWinStart, baseWinEnd, pastTargets);
          for (var pi = 0; pi < pastTargets.length; pi++) {
            var pt = pastTargets[pi];
            var pBaseEnd = pt.endBeat < loopEnd ? pt.endBeat : loopEnd;
            if (!(pBaseEnd > pt.onsetBeat + TI_EPS)) continue;
            var pvEnd = pBaseEnd - pkLen;
            if (!(pvEnd > windowStart + TI_EPS)) continue;
            var pvOnset = pt.onsetBeat - pkLen;
            if (!(pvOnset < previewEnd - TI_EPS)) continue;
            add(pt, -pk, pvOnset, pvEnd, pBaseEnd);
          }
        }
      }
    }
  }

  // 可选：调用方确认仍真实持续的循环前长音，只保留本轮尾音，不生成副本。
  if (lp.carry) {
    var carry = lp.carry;
    var ids = null;
    if (typeof carry === 'object' && typeof carry.length === 'number') {
      ids = carry;
    } else if (typeof carry === 'object') {
      ids = [];
      for (var ck in carry) {
        if (Object.prototype.hasOwnProperty.call(carry, ck) && carry[ck]) ids.push(ck);
      }
    }
    if (ids) {
      var seen = Object.create(null);
      for (var ci = 0; ci < ids.length; ci++) {
        if (ids[ci] === undefined || ids[ci] === null) continue;
        var key = String(ids[ci]);
        if (seen[key]) continue;
        seen[key] = true;
        var carried = ctx._byId[key];
        if (!carried) continue;
        if (carried.onsetBeat >= loopStart - TI_EPS) continue; // 循环内目标由上面处理
        if (carried.onsetBeat >= loopEnd - TI_EPS) continue;
        var carriedEnd = carried.endBeat < loopEnd ? carried.endBeat : loopEnd;
        if (!(carriedEnd > carried.onsetBeat + TI_EPS)) continue;
        if (!(carriedEnd > cb + TI_EPS)) continue; // 只在真实持续时保留尾部
        if (!(carried.onsetBeat < previewEnd - TI_EPS)) continue;
        ctx.stats.targetsScanned++;
        add(carried, 0, carried.onsetBeat, carriedEnd, carriedEnd);
      }
    }
  }

  entries.sort(tiCompareEntry);
  var occurrences = new Array(entries.length);
  for (var e = 0; e < entries.length; e++) occurrences[e] = entries[e].occ;

  // 折返线：每轮渲染 r=0..maxRounds-1，对应 loopEnd + r×len 处的边界。
  var markers = [];
  for (var k = 0; k < this.maxRounds; k++) {
    var boundary = loopEnd + k * len;
    if (boundary > previewEnd + TI_EPS) break;
    if (boundary >= cb - TI_EPS) {
      markers.push({ beat: boundary, round: k, nextBeat: loopStart + k * len });
    }
  }
  // 最后一轮之后仍有落入预览窗的折返边界 → 后续轮次被上限截断。
  if (loopEnd + this.maxRounds * len <= previewEnd + TI_EPS) truncated = true;

  this.stats.occurrencesReturned += occurrences.length;
  return {
    occurrences: occurrences,
    loopActive: true,
    loopInfo: { start: loopStart, end: loopEnd, length: len },
    loopMarkers: markers,
    truncated: truncated,
  };
};

/*
 * 工厂便捷函数（等价于 new TargetIndex(targets, options)）。
 */
function buildTargetIndex(targets, options) {
  return new TargetIndex(targets, options);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    TargetIndex: TargetIndex,
    buildTargetIndex: buildTargetIndex,
    TI_EPS: TI_EPS,
    TI_DEFAULT_MAX_ROUNDS: TI_DEFAULT_MAX_ROUNDS,
  };
}


/* ===== score-sync.js ===== */
'use strict';

/*
 * ScoreSync：Arrangement 谱面的增量只读同步器（PRD2 §07 / M1，纯逻辑）。
 *
 * 输入：与 lom-gateway.js 相同的只读网关接口
 *   gateway.getCount(path, child) / getNumber(path, prop) / getString(path, prop)
 *   gateway.getObjectId(path) / getNotes(clipPath) / getOwnTrackPath()
 * 可选：调用方在每次 sync() 外层负责 gateway.beginRead()/endRead()（MaxLomGateway 需要）。
 * 只调用上述只读方法，不调用任何 setter / call 写入；不依赖 score.js 或任何构建期变量。
 *
 * 同步与发布：
 *  - 每次 sync() 读轨道/片段元数据（对象 ID、轨名、has_midi_input、clip 的 9 个属性）。
 *  - clip 元数据变化默认去抖 metaDebounceMs=300ms：连续拖动 start/end/loop 等期间保留
 *    已提交 meta/notes，不重读、不发布；观察值稳定满 300ms 后才提交新 meta 并标
 *    needsRead 立即重读该片段。观察值回到已提交值则撤销 pending。新建片段、新激活/
 *    重新参与轨的片段立即读；只改片段索引/路径只更新定位，不要求重读 notes。
 *  - notes 默认按片段轮询核对。循环播放且已绑定有效 notes 通知时，
 *    变化优先唤醒读取，静态内容仍每 1200ms 复核。其余场景沿用原节奏：
 *      · 播放中且可见/活跃（视窗与片段 [start_time,end_time) 相交，或显式 activeClipKeys）：
 *        约 300ms（activePollMs）。
 *      · 其他参与片段：约 1900ms（normalPollMs，留 5ms tick 余量保证 ≤2s）。
 *      · 停播：一律 1900ms，不启用 300ms；元数据未稳定的片段暂停普通轮询。
 *      轮询字段：pitch/start_time/duration/velocity/mute/probability/velocity_deviation/
 *      release_velocity 与增删/撤销/note_id 等（按 score 与 identity 两类签名分别判断）。
 *  - 普通轮询到期不阻塞发布：complete 只表示「无仍待强制读取(needsRead)的片段、无未解决
 *    读取错误」。一轮内按预算读部分到期片段后，只要强制项清空即可发布已观察到的变化，
 *    剩余普通到期片段留到下一轮（stats.pollsPending）。
 *  - 每轮读取预算：默认自适应，按参与片段数与调用节奏（env.callIntervalMs 提示或最近
 *    sync 间隔的滑动估计 / activePollMs）计算并限制在 2–24；选项 maxNotesReadsPerRound
 *    可显式覆盖（测试/特殊调用），默认 null 表示自适应。强制片段优先于普通到期片段。
 *  - 读取失败记录 readErrors 并保留最后一次有效发布；失败片段保持 needsRead 与 lastError，
 *    退避 retryMs 后重试；重试成功且无其他强制待读后一次发布完整新状态（含失败期间
 *    已成功读取的其他片段变化）。不发布半成品；过期批次（强制批处理中 meta/角色/顺序
 *    变化）作废并计入 stats.batchStale。
 *  - 角色只按 track.key 查找（对象映射或函数）。非活动角色轨、弹奏轨、非 MIDI 轨不枚举
 *    arrangement_clips、不调用 getNotes；角色从无到有/恢复 ready 时加载该轨；
 *    left/right/unsplit 之间切换不重读 notes。
 *  - 角色值可为 'left'|'right'|'unsplit'|'none'，或 { role, status:'ready'|'pending'|'missing' }
 *    / { role, pending:true } / { role, missing:true }；pending/missing 暂停参与
 *    （有效角色 none），轨道清单保留原角色并标记。
 *  - 一次性候选核对：setCandidateKeys(keys)（别名 prepareCandidateScan）只读取指定且尚未
 *    参与、非弹奏的 MIDI 轨的 clips/notes，结果带入 snapshot/trackSnapshots（role 仍为
 *    none，不进 score 版本）；完整一轮无强制待读/错误后自动清空，模块不会自动重加。
 *    清空后已读候选证据被冻结保留（clipState='retained'）：不再读/轮询，tracks/identity/
 *    state 签名与候选态一致（不触发额外发布），供外部持续 reconcile 指纹；重新
 *    setCandidateKeys 或候选轨重新参与时，已缓存 eligible 片段立即强制重读一次。
 *    真正失活（active→none）或候选轨变为弹奏轨/非 MIDI 时仍清空缓存。
 *
 * 三份观测签名与发布标志：
 *  - score：仅 active 参与轨的 clip 元数据 + notes 的 score 字段（pitch/start_time/
 *    duration/velocity/mute，不含 note_id/probability/velocity_deviation/release_velocity，
 *    与音符顺序、轨名、轨序、clip 索引/路径无关）。只有 score 变化才 version++、
 *    changed=true（engine 谱面版本）；首次完整发布视为 score 变化（version=1）。
 *  - tracks：MIDI 轨清单（含 clips/midiClips 等）变化 → tracksChanged=true，更新 tracks。
 *  - identity：active/candidate 的 clips 元数据 + 指纹所需 notes 字段（pitch/start/duration/
 *    velocity/mute/probability/velocity_deviation/release_velocity，不含 note_id、clip key、
 *    顺序）以及轨道 role/pending/missing/isPlayingTrack 状态 → identityChanged=true，
 *    供外部重新指纹匹配（不升 engine 版本，不清判定）。
 *  - state：snapshot 内容（含全部 notes 字段/note_id/clip key/轨名/轨序）变化 →
 *    stateChanged=true。只要 score/tracks/identity/state 任一变化，就重建并更新
 *    snapshot/tracks/trackSnapshots（changed 仍只表示 score 变化）。
 *
 * API：
 *   var sync = new ScoreSync(gateway, {
 *     roles: { '<trackKey>': 'left' | ... } | function(info),
 *     activePollMs: 300, normalPollMs: 1900, retryMs: 300,
 *     maxNotesReadsPerRound: null, // null/缺省=自适应 2–24；数值=显式覆盖
 *     metaDebounceMs: 300,         // 0 = 立即提交元数据变化
 *     previewBeats: 8, pastBeats: 2, assumeAllMidiWhenNoneReported: true,
 *   });
 *   sync.setRoles(roles); sync.setCandidateKeys(keys); sync.clearCandidateKeys();
 *   var res = sync.sync(nowMs, {
 *     playing: false, currentBeat: 12.5, previewBeats: 8, pastBeats: 2,
 *     activeClipKeys: ['...'], visibleClipKeys: ['...'],
 *     callIntervalMs: 100, // 可选：调用节奏提示（否则用最近 sync 间隔估计）
 *     roles: {...},        // 可选：覆盖构造时的角色表
 *   });
 *   sync.version / sync.snapshot / sync.tracks / sync.trackSnapshots 为最近一次发布值；
 *   sync.getTrackSnapshot(key) 取某轨最近一次发布的完整快照（含 clips/notes）。
 *
 * 返回字段（无 index，无 buildArrangementTargets 调用；宿主用 snapshot 在 engine 侧建索引）：
 *   {
 *     complete,       // 本轮无强制待读/错误；普通到期或去抖中片段不阻塞
 *     changed,        // 发布且 score 变化（engine 版本，version 自增）
 *     version,        // 最近一次 score 版本；首次完整发布前为 0
 *     snapshot,       // 最近一次发布：{tracks, readErrors:[], complete:true}；首次前 null
 *     tracks,         // 最近一次发布的 MIDI 轨清单：{key,index,name,role,effectiveRole,
 *                     //   roleStatus,pending,missing,isPlayingTrack,hasMidiInput,clips,midiClips}
 *     trackSnapshots, // 最近一次发布：按 track.key 的完整轨道快照（含 clips/notes）
 *     tracksChanged,  // 本次发布更新了轨道清单
 *     identityChanged,// 本次发布更新了身份相关数据（指纹输入/角色状态）
 *     stateChanged,   // 本次发布更新了 snapshot/tracks/trackSnapshots 任一
 *     readErrors,     // 当前未解决的读取错误（含失败片段保留的错误）
 *     stats,          // 本次调用统计 + cumulative
 *     busies,         // 仍待强制读取（needsRead，含失败退避中）的片段 key；不含普通到期
 *   }
 * 首次发布前 snapshot/tracks/trackSnapshots 为空（null/[]/{}），version=0。
 * 调用方：changed===true 才更新 engine 谱面版本；tracksChanged 更新 UI 轨列表；
 * identityChanged 才重新指纹匹配；stateChanged 才替换 snapshot/trackSnapshots；
 * complete===false 时保留旧值。完整扫描成功发布后一次性候选键自动清空。
 *
 * 限制：
 *  - 元数据每次 sync() 都读；notes 才按轮询。调用频率越高元数据读取次数线性增加。
 *  - 缓存以 getObjectId 为键；对象 ID 缺失时退化为路径（重排/替换靠元数据签名发现）。
 *  - has_midi_input 全为 0 时视为旧网关未提供该属性，默认所有轨当候选 MIDI；可用
 *    assumeAllMidiWhenNoneReported:false 关闭。任一轨报告 MIDI 后按属性过滤。
 *  - 元数据变化延迟 = metaDebounceMs（默认 300ms）+ 调用间隔；notes 变化延迟 =
 *    activePollMs/normalPollMs + 调用间隔。宿主调用间隔过大时实际延迟随之变大。
 *  - 不新建谱面索引/数组排序；下游由 snapshot 构建索引。未在真实 Max/Live 运行。
 *
 * v0.3 性能：
 *  - 每次 getNotes 后先与上次成功读取的规范化音符逐项比较（单趟、不分配、不排序）。
 *    数值按 normalize 的同一口径转换后比较，note_id 按严格类型比较；“新数组、相同内容”
 *    与复用旧数组都走快速路径：跳过规范化、三份签名与排序/序列化，只更新读取时间，
 *    notesChanged 不变、不发布。
 *  - 任一字段、note_id 或顺序不同即进入慢路径：重新规范化并用单趟顺序/交换律散列
 *    同时算三份签名（无排序、无大字符串），三类签名的语义与发布规则不变。
 *  - env.budgetMs（或构造选项 budgetMs，默认 0=不限）为单次 sync 的读取时间预算：
 *    超预算后不再开始新的 notes 读取（至少读取 1 个到期片段），强制片段留到下一轮，
 *    保证心跳/调度不被大批次长时间占用。预算只限制本轮读取数量，不改变轮询上限。
 *  - 非强制到期片段按超期比例（已超过轮询周期多少）降序调度，同超期才偏向活跃片段；
 *    未读完的普通到期片段由核心在下一心跳继续，避免活跃片段永久压住远端/普通片段。
 */

var SCORE_SYNC_DEFAULTS = {
  activePollMs: 300,
  normalPollMs: 1900,
  retryMs: 300,
  maxNotesReadsPerRound: null,
  metaDebounceMs: 300,
  previewBeats: 8,
  pastBeats: 2,
  assumeAllMidiWhenNoneReported: true,
  budgetMs: 0,
};

var SCORE_SYNC_MIN_BUDGET = 2;
var SCORE_SYNC_MAX_BUDGET = 24;
var SCORE_SYNC_DEFAULT_CADENCE_MS = 16;

function scoreSyncErrorText(e) {
  if (e === null || e === undefined) return 'unknown read error';
  if (typeof e === 'string') return e;
  return String(e.message || e);
}

function scoreSyncToFiniteNumber(v, fallback) {
  if (Array.isArray(v)) v = v[0];
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function scoreSyncToBoolNumber(v) {
  if (Array.isArray(v)) v = v[0];
  if (v === true || v === 'true') return 1;
  if (v === false || v === 'false') return 0;
  var n = Number(v);
  return isFinite(n) ? (n ? 1 : 0) : 0;
}

function scoreSyncKeyFromId(id, fallback) {
  if (id === null || id === undefined || id === 0 || id === '0' || id === '') return fallback;
  return String(id);
}

function scoreSyncNormalizeRole(role) {
  if (role === 'left' || role === 'right' || role === 'unsplit') return role;
  return 'none';
}

function scoreSyncParseRoleEntry(entry) {
  var out = { role: 'none', status: 'none', pending: false, missing: false, effectiveRole: 'none' };
  if (entry === null || entry === undefined) return out;
  if (typeof entry === 'string') {
    out.role = scoreSyncNormalizeRole(entry);
    out.status = out.role === 'none' ? 'none' : 'ready';
    out.effectiveRole = out.role;
    return out;
  }
  if (typeof entry === 'object') {
    out.role = scoreSyncNormalizeRole(entry.role);
    var status = entry.status;
    if (status === 'missing' || entry.missing === true || entry.missing === 1 || entry.missing === '1') {
      out.status = 'missing';
      out.missing = true;
    } else if (status === 'pending' || entry.pending === true || entry.pending === 1 || entry.pending === '1') {
      out.status = 'pending';
      out.pending = true;
    } else if (out.role === 'none') {
      out.status = 'none';
    } else {
      out.status = 'ready';
    }
    out.effectiveRole = (out.status === 'ready' && out.role !== 'none') ? out.role : 'none';
    return out;
  }
  return out;
}

/*
 * 与 lom-snapshot.js 的 readClipNotes 保持同一规范化字段与默认值，
 * 生成的快照可直接交给 buildArrangementTargets（由宿主/测试调用）。
 */
function scoreSyncNormalizeNotes(notes) {
  // 全局函数/构造器在 Max 包脚本与 Node VM 中查找成本高，缓存为局部引用；
  // 单次遍历直接写索引，避免每字段调用跨作用域转换函数（25k 音符约 200k 次）。
  var isArr = Array.isArray;
  var isf = isFinite;
  var num = Number;
  if (!isArr(notes)) throw new Error('gateway.getNotes returned non-array');
  function toNum(v, fallback) {
    if (isArr(v)) v = v[0];
    var x = num(v);
    return isf(x) ? x : fallback;
  }
  function toMute(v) {
    if (isArr(v)) v = v[0];
    if (v === true || v === 'true') return 1;
    if (v === false || v === 'false') return 0;
    var x = num(v);
    return isf(x) ? (x ? 1 : 0) : 0;
  }
  var out = [];
  var k = 0;
  var nan = 0 / 0;
  for (var i = 0; i < notes.length; i++) {
    var n = notes[i];
    if (!n) continue;
    var muteRaw = n.mute !== undefined ? n.mute : n.muted;
    out[k++] = {
      note_id: (n.note_id !== undefined && n.note_id !== null) ? n.note_id : ((n.id !== undefined) ? n.id : i),
      pitch: toNum(n.pitch, nan),
      start_time: toNum(n.start_time !== undefined ? n.start_time : n.startTime, nan),
      duration: toNum(n.duration, nan),
      velocity: toNum(n.velocity, 100),
      mute: toMute(muteRaw),
      probability: n.probability !== undefined ? toNum(n.probability, 1) : 1,
      velocity_deviation: n.velocity_deviation !== undefined ? toNum(n.velocity_deviation, 0) : 0,
      release_velocity: n.release_velocity !== undefined ? toNum(n.release_velocity, 64) : 64,
    };
  }
  return out;
}

/*
 * 三份 notes 签名改为单趟增量散列（Max 9 / V8 支持 Float64Array）：
 *  - score / identity 用逐音符 64 位散列做交换律累加，保持“与音符顺序无关”；
 *  - state 按数组顺序折叠（含 note_id），保持“顺序/内部字段变化必触发快照刷新”。
 * 旧实现每条音符构造规范字符串、排序整份数组再拼接哈希，25k 音符编辑时约 196ms，
 * 且为三份签名各遍历/分配一次。这里一次遍历、零排序、零大字符串，语义等价：
 * 数值按 normalize 后的 Number 比较（-0 归一，NaN 作为一个稳定值），
 * 字段范围与 score / identity / state 的划分保持 v0.2 不变。
 */
function scoreSyncHex32(x) {
  var s = (x >>> 0).toString(16);
  while (s.length < 8) s = '0' + s;
  return s;
}

/*
 * 返回 { score, identity, state }。三份签名与旧版语义逐类对齐：
 *  score   : pitch/start_time/duration/velocity/mute，忽略顺序与 note_id/概率字段；
 *  identity: 再纳入 probability/velocity_deviation/release_velocity，仍忽略顺序与 note_id；
 *  state   : 全部规范化字段 + note_id + 顺序。
 * 内容等价判定不依赖具体摘要文本格式；导出单函数与 _readClipNotes 共用此实现。
 */
function scoreSyncSignNotes(notes) {
  // Max v8 的包脚本运行在全局上下文，反复查全局函数/全局 var 很慢；
  // 把哈希器与缓冲引用放到本次调用局部，热循环内只做局部变量访问。
  var imul = Math.imul;
  var FNV = 0x01000193;
  var f64 = new Float64Array(1);
  var u32 = new Uint32Array(f64.buffer);
  function mix(h, x) {
    return imul(h ^ (x | 0), FNV);
  }
  function hashNum(h, n) {
    if (n === 0) n = 0; // -0 与 0 等价
    if (n !== n) {
      h = mix(h, 0x7ff80000);
      return mix(h, 0);
    }
    f64[0] = n;
    h = mix(h, u32[0]);
    return mix(h, u32[1]);
  }
  function hashStr(h, s) {
    s = String(s);
    for (var i = 0; i < s.length; i++) h = mix(h, s.charCodeAt(i));
    return h;
  }
  function hashId(h, id) {
    if (id === null) return mix(h, 0x4e554c4c);
    var t = typeof id;
    if (t === 'number') return hashNum(mix(h, 0x4e554d), id);
    if (t === 'string') return hashStr(mix(h, 0x535452), id);
    if (t === 'boolean') return mix(h, id ? 0x545255 : 0x46414c);
    if (t === 'undefined') return mix(h, 0x554e4446);
    // 对象/函数 note_id 是罕见路径：保持旧状态签名以 JSON 表示判断等价性。
    return hashStr(mix(h, 0x4f424a), JSON.stringify(id));
  }
  var sA = 0x811c9dc5 | 0, sB = 0x9e3779b9 | 0;
  var iA = 0x2545f491 | 0, iB = 0x85ebca6b | 0;
  var tA = 0xc2b2ae35 | 0, tB = 0x27d4eb2f | 0;
  var a, b, n;
  var count = 0;
  if (notes && notes.length) {
    for (var k = 0; k < notes.length; k++) {
      n = notes[k];
      if (!n) continue;
      count++;
      // score：5 个字段
      a = 0x811c9dc5 | 0; b = 0x5381 | 0;
      a = hashNum(a, n.pitch); b = hashNum(b, n.pitch);
      a = hashNum(a, n.start_time); b = hashNum(b, n.start_time);
      a = hashNum(a, n.duration); b = hashNum(b, n.duration);
      a = hashNum(a, n.velocity); b = hashNum(b, n.velocity);
      a = mix(a, n.mute); b = mix(b, n.mute);
      sA = (sA + a) | 0; sB = (sB + b) | 0;
      // identity：score 的 5 字段 + 概率 3 字段
      a = 0x2545f491 | 0; b = 0x9e3779b9 | 0;
      a = hashNum(a, n.pitch); b = hashNum(b, n.pitch);
      a = hashNum(a, n.start_time); b = hashNum(b, n.start_time);
      a = hashNum(a, n.duration); b = hashNum(b, n.duration);
      a = hashNum(a, n.velocity); b = hashNum(b, n.velocity);
      a = mix(a, n.mute); b = mix(b, n.mute);
      a = hashNum(a, n.probability); b = hashNum(b, n.probability);
      a = hashNum(a, n.velocity_deviation); b = hashNum(b, n.velocity_deviation);
      a = hashNum(a, n.release_velocity); b = hashNum(b, n.release_velocity);
      iA = (iA + a) | 0; iB = (iB + b) | 0;
      // state：按顺序折叠全部字段与 note_id
      tA = hashId(tA, n.note_id); tB = hashId(tB, n.note_id);
      tA = hashNum(tA, n.pitch); tB = hashNum(tB, n.pitch);
      tA = hashNum(tA, n.start_time); tB = hashNum(tB, n.start_time);
      tA = hashNum(tA, n.duration); tB = hashNum(tB, n.duration);
      tA = hashNum(tA, n.velocity); tB = hashNum(tB, n.velocity);
      tA = hashNum(tA, n.probability); tB = hashNum(tB, n.probability);
      tA = hashNum(tA, n.velocity_deviation); tB = hashNum(tB, n.velocity_deviation);
      tA = hashNum(tA, n.release_velocity); tB = hashNum(tB, n.release_velocity);
      tA = mix(tA, n.mute); tB = mix(tB, n.mute);
    }
  }
  return {
    score: 's' + count + ':' + scoreSyncHex32(sA) + scoreSyncHex32(sB),
    identity: 'i' + count + ':' + scoreSyncHex32(iA) + scoreSyncHex32(iB),
    state: 'f' + count + ':' + scoreSyncHex32(tA) + scoreSyncHex32(tB),
  };
}

function scoreSyncExportSignNotes(notes) {
  // 导出函数可能被外部/测试用原始 note 对象调用：先按模块同一 normalize 口径补默认值、
  // 处理别名/数组/数值转换再签名；内部 _readClipNotes 已持有规范化数组，直接走 signNotes。
  if (!Array.isArray(notes)) return scoreSyncSignNotes([]);
  return scoreSyncSignNotes(scoreSyncNormalizeNotes(notes));
}
function scoreSyncNotesSig(notes) { return scoreSyncExportSignNotes(notes).score; }
function scoreSyncIdentityNotesSig(notes) { return scoreSyncExportSignNotes(notes).identity; }
function scoreSyncStateNotesSig(notes) { return scoreSyncExportSignNotes(notes).state; }

// ---------------------------------------------------------------------------
// v0.3 未改动快速比较：与 normalize 完全相同的字段口径，单趟逐项比较，无分配/无排序。
// 返回 true 表示与上次成功读取的规范化音符（含顺序、note_id）完全一致。
// ---------------------------------------------------------------------------

function scoreSyncNotesUnchanged(raw, prev) {
  // 全部转换内联并缓存内置函数引用：Max v8/VM 中全局查找相对昂贵，此函数每 300ms 处理整片段。
  var isArray = Array.isArray;
  if (!isArray(raw) || !isArray(prev)) return false;
  var isf = isFinite;
  var num = Number;
  var nan = 0 / 0;
  var j = 0;
  var plen = prev.length;
  var rlen = raw.length;
  for (var i = 0; i < rlen; i++) {
    var n = raw[i];
    if (!n) continue;
    if (j >= plen) return false;
    var p = prev[j];
    var nid = (n.note_id !== undefined && n.note_id !== null)
      ? n.note_id : (n.id !== undefined ? n.id : i);
    var pid = p.note_id;
    // 对象/函数型 note_id 可能被原地修改，引用相等不足以证明内容未变 → 走慢路径用状态签名核对。
    if (nid !== null && (typeof nid === 'object' || typeof nid === 'function')) return false;
    if (pid !== null && (typeof pid === 'object' || typeof pid === 'function')) return false;
    if (!(nid === pid || (nid !== nid && pid !== pid))) return false;

    var v = n.pitch;
    if (isArray(v)) v = v[0];
    var x = num(v);
    if (!isf(x)) x = nan;
    var y = p.pitch;
    if (!(x === y || (x !== x && y !== y))) return false;

    v = n.start_time !== undefined ? n.start_time : n.startTime;
    if (isArray(v)) v = v[0];
    x = num(v);
    if (!isf(x)) x = nan;
    y = p.start_time;
    if (!(x === y || (x !== x && y !== y))) return false;

    v = n.duration;
    if (isArray(v)) v = v[0];
    x = num(v);
    if (!isf(x)) x = nan;
    y = p.duration;
    if (!(x === y || (x !== x && y !== y))) return false;

    v = n.velocity;
    if (isArray(v)) v = v[0];
    x = num(v);
    if (!isf(x)) x = 100;
    y = p.velocity;
    if (!(x === y || (x !== x && y !== y))) return false;

    v = n.mute !== undefined ? n.mute : n.muted;
    if (isArray(v)) v = v[0];
    var m;
    if (v === true || v === 'true') m = 1;
    else if (v === false || v === 'false') m = 0;
    else {
      x = num(v);
      m = isf(x) ? (x ? 1 : 0) : 0;
    }
    if (m !== p.mute) return false;

    if (n.probability !== undefined) {
      v = n.probability;
      if (isArray(v)) v = v[0];
      x = num(v);
      if (!isf(x)) x = 1;
      y = p.probability;
      if (!(x === y || (x !== x && y !== y))) return false;
    } else if (p.probability !== 1) return false;

    if (n.velocity_deviation !== undefined) {
      v = n.velocity_deviation;
      if (isArray(v)) v = v[0];
      x = num(v);
      if (!isf(x)) x = 0;
      y = p.velocity_deviation;
      if (!(x === y || (x !== x && y !== y))) return false;
    } else if (p.velocity_deviation !== 0) return false;

    if (n.release_velocity !== undefined) {
      v = n.release_velocity;
      if (isArray(v)) v = v[0];
      x = num(v);
      if (!isf(x)) x = 64;
      y = p.release_velocity;
      if (!(x === y || (x !== x && y !== y))) return false;
    } else if (p.release_velocity !== 64) return false;

    j++;
  }
  return j === plen;
}

function scoreSyncClipMetaSig(meta) {
  return [meta.is_midi_clip, meta.muted, meta.start_time, meta.end_time,
    meta.start_marker, meta.end_marker, meta.looping, meta.loop_start, meta.loop_end].join('|');
}

function scoreSyncClipEligible(meta) {
  return meta.is_midi_clip === 1 && meta.muted === 0;
}

function scoreSyncResetClipNotes(clip) {
  clip.notes = [];
  clip.scoreNotesSig = '';
  clip.identityNotesSig = '';
  clip.stateNotesSig = '';
  clip.hadSuccess = false;
  clip.lastSuccessMs = 0;
}

function scoreSyncCommitClipMeta(clip, meta, metaSig) {
  var wasEligible = clip.eligible;
  clip.meta = meta;
  clip.metaSig = metaSig;
  clip.pendingMeta = null;
  clip.pendingMetaSig = '';
  clip.pendingMetaSinceMs = 0;
  clip.eligible = scoreSyncClipEligible(meta);
  if (clip.eligible) {
    if (!wasEligible) scoreSyncResetClipNotes(clip);
    clip.needsRead = true;
    clip.lastAttemptMs = 0;
    clip.lastError = null;
  } else {
    scoreSyncResetClipNotes(clip);
    clip.lastAttemptMs = 0;
    clip.needsRead = false;
    clip.lastError = null;
  }
}

function scoreSyncClipsResolved(track) {
  if (!track || !track.clips) return true;
  for (var i = 0; i < track.clips.length; i++) {
    var c = track.clips[i];
    if (c.needsRead || c.lastError) return false;
  }
  return true;
}

function scoreSyncClampNumber(v, fallback, min) {
  var n = Number(v);
  if (!isFinite(n)) return fallback;
  if (n < min) return min;
  return n;
}

function scoreSyncNoFlags() {
  return { changed: false, tracksChanged: false, identityChanged: false, stateChanged: false };
}

function ScoreSync(gateway, options) {
  if (!gateway) throw new Error('ScoreSync requires a read-only gateway');
  options = options || {};
  this.gateway = gateway;
  var o = {};
  var k;
  for (k in SCORE_SYNC_DEFAULTS) {
    if (Object.prototype.hasOwnProperty.call(SCORE_SYNC_DEFAULTS, k)) o[k] = SCORE_SYNC_DEFAULTS[k];
  }
  for (k in options) {
    if (Object.prototype.hasOwnProperty.call(options, k)) o[k] = options[k];
  }
  o.activePollMs = scoreSyncClampNumber(o.activePollMs, SCORE_SYNC_DEFAULTS.activePollMs, 1);
  o.normalPollMs = scoreSyncClampNumber(o.normalPollMs, SCORE_SYNC_DEFAULTS.normalPollMs, 1);
  o.retryMs = scoreSyncClampNumber(o.retryMs, SCORE_SYNC_DEFAULTS.retryMs, 0);
  o.metaDebounceMs = scoreSyncClampNumber(o.metaDebounceMs, SCORE_SYNC_DEFAULTS.metaDebounceMs, 0);
  var explicitBudget = o.maxNotesReadsPerRound;
  if (explicitBudget === null || explicitBudget === undefined || !isFinite(Number(explicitBudget))) {
    o.maxNotesReadsPerRound = null;
  } else {
    o.maxNotesReadsPerRound = Math.max(1, Math.floor(Number(explicitBudget)));
  }
  o.previewBeats = scoreSyncClampNumber(o.previewBeats, SCORE_SYNC_DEFAULTS.previewBeats, 0);
  o.pastBeats = scoreSyncClampNumber(o.pastBeats, SCORE_SYNC_DEFAULTS.pastBeats, 0);
  o.budgetMs = scoreSyncClampNumber(o.budgetMs, 0, 0);
  this.options = o;

  this.roles = options.roles !== undefined ? options.roles : {};
  this._candidateKeys = {};
  this._candidateRefreshKeys = {};
  this._trackCache = new Map();
  this._noteTexts = new Map();
  this._noteTextChars = 0;
  this._trackOrder = [];
  this._prevMetaSig = '';
  this._structureEpoch = 0;
  this._batch = null;
  this._batchSeq = 0;
  this._stateDirty = true;
  this._lastSyncAtMs = null;
  this._ewmaCallIntervalMs = 0;

  this.version = 0;
  this.snapshot = null;
  this.tracks = [];
  this.trackSnapshots = {};
  this._published = null;

  this.counters = {
    syncs: 0,
    metaReads: 0,
    notesReads: 0,
    notesFailed: 0,
    notesChanged: 0,
    publishes: 0,
    statePublishes: 0,
    tracksChanges: 0,
    identityChanges: 0,
    batchesStarted: 0,
    batchesCompleted: 0,
    batchesFailed: 0,
    batchesStale: 0,
    notesFastSkips: 0,
    notesParseSkips: 0,
    notesSlowReads: 0,
    signatureBuilds: 0,
  };
}

ScoreSync.prototype.setRoles = function (roles) {
  this.roles = roles || {};
};

/*
 * 一次性候选扫描：下一轮（可能跨多次 sync）对指定 track.key 的未参与、非弹奏 MIDI 轨
 * 读取 clips/notes，供外部身份层核对指纹。完整一轮无强制待读/错误后自动清空；
 * 模块不会自动重加，需要继续观察时由调用方重新设置。
 */
ScoreSync.prototype.setCandidateKeys = function (keys) {
  var map = {};
  if (typeof keys === 'string') {
    if (keys) map[keys] = true;
  } else if (Array.isArray(keys)) {
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== null && keys[i] !== undefined && keys[i] !== '') map[String(keys[i])] = true;
    }
  } else if (keys && typeof keys === 'object') {
    for (var k in keys) {
      if (Object.prototype.hasOwnProperty.call(keys, k) && keys[k]) map[String(k)] = true;
    }
  }
  // 明确重新请求的键（此前未请求/已被自动清空）→ 下次扫描强制重读一次已缓存 eligible 片段
  var prev = this._candidateKeys || {};
  var oldRefresh = this._candidateRefreshKeys || {};
  var refresh = {};
  for (var rk in map) {
    if (!Object.prototype.hasOwnProperty.call(map, rk)) continue;
    if (!Object.prototype.hasOwnProperty.call(prev, rk) || oldRefresh[rk]) refresh[rk] = true;
  }
  this._candidateKeys = map;
  this._candidateRefreshKeys = refresh;
  return this;
};

ScoreSync.prototype.prepareCandidateScan = ScoreSync.prototype.setCandidateKeys;

ScoreSync.prototype.clearCandidateKeys = function () {
  this._candidateKeys = {};
  this._candidateRefreshKeys = {};
  return this;
};

ScoreSync.prototype.getTrackSnapshot = function (key) {
  if (key === null || key === undefined) return null;
  var k = String(key);
  if (Object.prototype.hasOwnProperty.call(this.trackSnapshots, k)) return this.trackSnapshots[k];
  return null;
};

ScoreSync.prototype._hasCandidateKeys = function () {
  for (var k in this._candidateKeys) {
    if (Object.prototype.hasOwnProperty.call(this._candidateKeys, k)) return true;
  }
  return false;
};

ScoreSync.prototype._roleFor = function (info, roles) {
  var entry;
  if (typeof roles === 'function') {
    entry = roles(info);
  } else if (roles && typeof roles === 'object') {
    if (info && info.key !== null && info.key !== undefined && Object.prototype.hasOwnProperty.call(roles, info.key)) {
      entry = roles[info.key];
    } else if (info && info.path && Object.prototype.hasOwnProperty.call(roles, info.path)) {
      entry = roles[info.path];
    }
  }
  return scoreSyncParseRoleEntry(entry);
};

ScoreSync.prototype._scanStructure = function (roles) {
  var gw = this.gateway;
  var counter = { reads: 0 };
  var t0 = Date.now();
  var result = { tracks: [], errors: [], metaReads: 0, ms: 0 };
  var ti;
  var ci;
  var pi;

  function finish() {
    result.metaReads = counter.reads;
    result.ms = Math.max(0, Date.now() - t0);
    return result;
  }

  var ownPath = '';
  try {
    counter.reads++;
    var op = gw.getOwnTrackPath();
    ownPath = (op === null || op === undefined) ? '' : String(op);
  } catch (e) {
    result.errors.push({ path: 'this_device canonical_parent', scope: 'own_track', error: scoreSyncErrorText(e) });
    return finish();
  }
  var ownId = null;
  if (ownPath) {
    try {
      counter.reads++;
      ownId = gw.getObjectId(ownPath);
    } catch (e2) {
      result.errors.push({ path: ownPath, scope: 'own_track', error: scoreSyncErrorText(e2) });
      return finish();
    }
  }
  var trackCount;
  try {
    counter.reads++;
    trackCount = Number(gw.getCount('live_set', 'tracks'));
  } catch (e3) {
    result.errors.push({ path: 'live_set', scope: 'tracks', error: scoreSyncErrorText(e3) });
    return finish();
  }
  if (!isFinite(trackCount) || trackCount < 0 || Math.floor(trackCount) !== trackCount) {
    result.errors.push({ path: 'live_set', scope: 'tracks', error: 'invalid track count: ' + String(trackCount) });
    return finish();
  }

  // 第一阶段：轨道身份/名称/MIDI 属性。非参与轨到此为止，不枚举 clips。
  var rawTracks = [];
  var anyMidiInput = false;
  for (ti = 0; ti < trackCount; ti++) {
    var tpath = 'live_set tracks ' + ti;
    var raw = { path: tpath, index: ti, id: null, name: '', hasMidiInput: 0 };
    try {
      counter.reads++;
      raw.id = gw.getObjectId(tpath);
      counter.reads++;
      var nm = gw.getString(tpath, 'name');
      raw.name = (nm === null || nm === undefined) ? '' : String(nm);
      counter.reads++;
      raw.hasMidiInput = scoreSyncToBoolNumber(gw.getNumber(tpath, 'has_midi_input'));
    } catch (e4) {
      result.errors.push({
        path: tpath, scope: 'track', trackIndex: ti,
        trackKey: (raw.id !== null && raw.id !== undefined) ? String(raw.id) : undefined,
        error: scoreSyncErrorText(e4),
      });
      return finish();
    }
    if (raw.hasMidiInput) anyMidiInput = true;
    rawTracks.push(raw);
  }
  var assumeAllMidi = this.options.assumeAllMidiWhenNoneReported !== false && !anyMidiInput;
  var candidateKeys = this._candidateKeys || {};

  for (var r = 0; r < rawTracks.length; r++) {
    var rt = rawTracks[r];
    var key = scoreSyncKeyFromId(rt.id, rt.path);
    var isMidi = rt.hasMidiInput ? true : assumeAllMidi;
    var isPlaying = false;
    if (ownPath && rt.path === ownPath) isPlaying = true;
    else if (ownId !== null && ownId !== undefined && rt.id !== null && rt.id !== undefined && String(ownId) === String(rt.id)) isPlaying = true;
    var roleInfo = this._roleFor({ key: key, path: rt.path, index: rt.index, name: rt.name }, roles);
    var active = isMidi && !isPlaying && roleInfo.status === 'ready' && roleInfo.effectiveRole !== 'none';
    var candidate = false;
    if (!active && isMidi && !isPlaying && Object.prototype.hasOwnProperty.call(candidateKeys, key) && candidateKeys[key]) {
      candidate = true;
    }
    var obs = {
      key: key, path: rt.path, index: rt.index, name: rt.name, hasMidiInput: rt.hasMidiInput,
      isMidiTrack: isMidi, isPlayingTrack: isPlaying,
      declaredRole: roleInfo.role, roleStatus: roleInfo.status, pending: roleInfo.pending, missing: roleInfo.missing,
      effectiveRole: active ? roleInfo.effectiveRole : 'none',
      active: active, candidate: candidate, clips: [],
    };
    if (active || candidate) {
      var clipCount;
      try {
        counter.reads++;
        clipCount = Number(gw.getCount(rt.path, 'arrangement_clips'));
      } catch (e5) {
        result.errors.push({
          path: rt.path, scope: 'arrangement_clips', trackIndex: rt.index, trackKey: key, trackName: rt.name,
          error: scoreSyncErrorText(e5),
        });
        return finish();
      }
      if (!isFinite(clipCount) || clipCount < 0 || Math.floor(clipCount) !== clipCount) {
        result.errors.push({
          path: rt.path, scope: 'arrangement_clips', trackIndex: rt.index, trackKey: key, trackName: rt.name,
          error: 'invalid clip count: ' + String(clipCount),
        });
        return finish();
      }
      var clipProps = ['is_midi_clip', 'muted', 'start_time', 'end_time', 'start_marker', 'end_marker', 'looping', 'loop_start', 'loop_end'];
      for (ci = 0; ci < clipCount; ci++) {
        var cpath = rt.path + ' arrangement_clips ' + ci;
        var cid = null;
        var vals = [];
        try {
          counter.reads++;
          cid = gw.getObjectId(cpath);
          for (pi = 0; pi < clipProps.length; pi++) {
            counter.reads++;
            vals.push(gw.getNumber(cpath, clipProps[pi]));
          }
        } catch (e6) {
          result.errors.push({
            path: cpath, scope: 'clip', trackIndex: rt.index, trackKey: key, trackName: rt.name,
            clipIndex: ci, clipKey: (cid !== null && cid !== undefined) ? String(cid) : cpath,
            error: scoreSyncErrorText(e6),
          });
          return finish();
        }
        var clipKey = scoreSyncKeyFromId(cid, cpath);
        var meta = {
          is_midi_clip: scoreSyncToBoolNumber(vals[0]),
          muted: scoreSyncToBoolNumber(vals[1]),
          start_time: scoreSyncToFiniteNumber(vals[2], 0),
          end_time: scoreSyncToFiniteNumber(vals[3], 0),
          start_marker: scoreSyncToFiniteNumber(vals[4], 0),
          end_marker: scoreSyncToFiniteNumber(vals[5], 0),
          looping: scoreSyncToBoolNumber(vals[6]),
          loop_start: scoreSyncToFiniteNumber(vals[7], 0),
          loop_end: scoreSyncToFiniteNumber(vals[8], 0),
        };
        obs.clips.push({
          key: clipKey, index: ci, path: cpath,
          meta: meta, metaSig: scoreSyncClipMetaSig(meta),
        });
      }
    }
    result.tracks.push(obs);
  }
  return finish();
};

ScoreSync.prototype._commitStructure = function (scan, now, callStats) {
  var observed = scan.tracks;
  var debounce = this.options.metaDebounceMs;
  var nextMap = new Map();
  var order = [];
  var i;
  var j;
  for (i = 0; i < observed.length; i++) {
    var obs = observed[i];
    var prevTrack = this._trackCache.get(obs.key);
    var track = prevTrack || { key: obs.key, clips: [], clipMap: new Map() };
    track.index = obs.index;
    track.path = obs.path;
    track.name = obs.name;
    track.hasMidiInput = obs.hasMidiInput;
    track.isMidiTrack = obs.isMidiTrack;
    track.isPlayingTrack = obs.isPlayingTrack;
    track.declaredRole = obs.declaredRole;
    track.roleStatus = obs.roleStatus;
    track.pending = obs.pending;
    track.missing = obs.missing;
    track.effectiveRole = obs.effectiveRole;
    track.active = obs.active;
    track.candidate = obs.candidate;

    // clipState: active 参与读谱；candidate 一次性候选扫描；retained 候选键消费后冻结证据；
    // none 真正失活/未参与（清空 clips）。
    var prevState = prevTrack ? prevTrack.clipState : 'none';
    var newState;
    if (obs.active) newState = 'active';
    else if (obs.candidate) newState = 'candidate';
    else if ((prevState === 'candidate' || prevState === 'retained')
      && obs.isMidiTrack && !obs.isPlayingTrack && prevTrack && scoreSyncClipsResolved(prevTrack)) {
      newState = 'retained';
    } else {
      newState = 'none';
    }
    track.clipState = newState;
    if (newState === 'none') {
      track.clips = [];
      track.clipMap = new Map();
    } else if (newState === 'retained') {
      // 冻结已读取的候选 clips/notes 证据：不读、不轮询；只清除未提交的去抖暂存
      var keptClips = prevTrack.clips;
      for (j = 0; j < keptClips.length; j++) {
        var kc = keptClips[j];
        if (kc.pendingMetaSig) {
          kc.pendingMeta = null;
          kc.pendingMetaSig = '';
          kc.pendingMetaSinceMs = 0;
        }
      }
      track.clips = keptClips;
      track.clipMap = prevTrack.clipMap;
    } else {
      var oldClipMap = prevTrack ? prevTrack.clipMap : null;
      var newClips = [];
      var newClipMap = new Map();
      var refreshKey = newState === 'candidate' && this._candidateRefreshKeys
        && this._candidateRefreshKeys[obs.key];
      var forceRefresh = newState === 'candidate' && (prevState === 'retained' || !!refreshKey);
      for (j = 0; j < obs.clips.length; j++) {
        var oc = obs.clips[j];
        var oldClip = oldClipMap ? oldClipMap.get(oc.key) : null;
        var clip;
        if (oldClip) {
          clip = oldClip;
          clip.index = oc.index;
          clip.path = oc.path;
          if (oc.metaSig === clip.metaSig) {
            // 观察值与已提交值一致：撤回未稳定变化
            clip.pendingMeta = null;
            clip.pendingMetaSig = '';
            clip.pendingMetaSinceMs = 0;
          } else if (clip.pendingMetaSig && oc.metaSig === clip.pendingMetaSig) {
            if ((now - clip.pendingMetaSinceMs) >= debounce) {
              scoreSyncCommitClipMeta(clip, oc.meta, oc.metaSig);
            }
          } else {
            // 新的未稳定元数据（连续拖动会重置稳定计时）
            clip.pendingMeta = oc.meta;
            clip.pendingMetaSig = oc.metaSig;
            clip.pendingMetaSinceMs = now;
            if (debounce <= 0) {
              scoreSyncCommitClipMeta(clip, oc.meta, oc.metaSig);
            }
          }
        } else {
          // 新建片段 / 新激活（重新参与）轨的片段：立即提交并读取
          clip = {
            key: oc.key, index: oc.index, path: oc.path,
            meta: oc.meta, metaSig: oc.metaSig,
            eligible: scoreSyncClipEligible(oc.meta),
            pendingMeta: null, pendingMetaSig: '', pendingMetaSinceMs: 0,
            notes: [], scoreNotesSig: '', identityNotesSig: '', stateNotesSig: '',
            hadSuccess: false, needsRead: false, lastAttemptMs: 0, lastSuccessMs: 0, lastError: null,
          };
          if (clip.eligible) clip.needsRead = true;
        }
        newClips.push(clip);
        newClipMap.set(clip.key, clip);
      }
      if (refreshKey) delete this._candidateRefreshKeys[obs.key];
      if (forceRefresh) {
        // 重新明确请求候选扫描（或从冻结证据恢复扫描）：已缓存 eligible 片段强制重读一次
        for (j = 0; j < newClips.length; j++) {
          var fc = newClips[j];
          if (fc.eligible && !fc.pendingMetaSig) {
            fc.needsRead = true;
            fc.lastAttemptMs = 0;
            fc.lastError = null;
          }
        }
      }
      if (newState === 'active' && prevState === 'retained') {
        // 绑定角色直接复用冻结证据：视为此刻刚核对过，下一次轮询从绑定时刻起算
        for (j = 0; j < newClips.length; j++) {
          var ac = newClips[j];
          if (ac.eligible && !ac.needsRead) ac.lastSuccessMs = now;
        }
      }
      track.clips = newClips;
      track.clipMap = newClipMap;
    }
    nextMap.set(track.key, track);
    order.push(track.key);
  }
  this._trackCache = nextMap;
  this._trackOrder = order;

  // 已提交结构签名（不含 pendingMeta 与 notes 内容；notes 变化由 _readClipNotes 标脏）
  var metaParts = [];
  for (i = 0; i < order.length; i++) {
    var t = nextMap.get(order[i]);
    var evidenceFlag = (t.clipState === 'candidate' || t.clipState === 'retained') ? 1 : 0;
    metaParts.push(['T', t.key, t.index, t.path, t.name, t.hasMidiInput, t.isMidiTrack ? 1 : 0,
      t.isPlayingTrack ? 1 : 0, t.declaredRole, t.roleStatus, t.pending ? 1 : 0,
      t.missing ? 1 : 0, t.effectiveRole, t.active ? 1 : 0, evidenceFlag]);
    for (j = 0; j < t.clips.length; j++) {
      var c = t.clips[j];
      metaParts.push(['C', c.key, c.index, c.path, c.metaSig, c.eligible ? 1 : 0]);
    }
  }
  var metaSig = JSON.stringify(metaParts);
  if (metaSig !== this._prevMetaSig) {
    this._prevMetaSig = metaSig;
    this._structureEpoch++;
    this._stateDirty = true;
    if (this._batch && this._batch.epoch !== this._structureEpoch) {
      this._closeBatch('stale', now, callStats);
    }
  }
};

ScoreSync.prototype._clipPriority = function (env) {
  env = env || {};
  var playing = env.playing === true || env.playing === 1 || env.playing === '1';
  var explicit = {};
  var explicitCount = 0;
  function addList(list) {
    if (!list) return;
    var s;
    if (Array.isArray(list)) {
      for (var j = 0; j < list.length; j++) {
        s = String(list[j]);
        if (!explicit[s]) {
          explicit[s] = true;
          explicitCount++;
        }
      }
    } else if (typeof list === 'object') {
      for (var k in list) {
        if (Object.prototype.hasOwnProperty.call(list, k) && list[k]) {
          s = String(k);
          if (!explicit[s]) {
            explicit[s] = true;
            explicitCount++;
          }
        }
      }
    }
  }
  addList(env.activeClipKeys);
  addList(env.visibleClipKeys);
  var hasBeat = env.currentBeat !== undefined && env.currentBeat !== null && isFinite(Number(env.currentBeat));
  var preview = (env.previewBeats !== undefined && env.previewBeats !== null && isFinite(Number(env.previewBeats)))
    ? Number(env.previewBeats) : this.options.previewBeats;
  var behind = (env.pastBeats !== undefined && env.pastBeats !== null && isFinite(Number(env.pastBeats)))
    ? Number(env.pastBeats) : this.options.pastBeats;
  if (preview < 0) preview = this.options.previewBeats;
  if (behind < 0) behind = this.options.pastBeats;
  var windowStart = 0;
  var windowEnd = 0;
  if (hasBeat) {
    windowStart = Number(env.currentBeat) - behind;
    windowEnd = Number(env.currentBeat) + preview;
  }
  // 播放中却未给位置/显式 key 时，无法区分可见性：所有参与片段按活跃节奏核对
  var assumeAll = playing && !hasBeat && explicitCount === 0;
  return {
    playing: playing,
    isActive: function (clip) {
      if (!playing) return false;
      if (assumeAll) return true;
      if (explicit[clip.key] || explicit[clip.path]) return true;
      if (hasBeat) {
        var s = clip.meta.start_time;
        var e = clip.meta.end_time;
        if (isFinite(s) && isFinite(e) && e > s && s < windowEnd && e > windowStart) return true;
      }
      return false;
    },
  };
};

ScoreSync.prototype._pendingState = function (now, priority) {
  var tasks = [];
  var forcedPendingKeys = [];
  var pollDueKeys = [];
  var eligibleCount = 0;
  var nextDueAt = 0;
  var seq = 0;
  for (var ti = 0; ti < this._trackOrder.length; ti++) {
    var track = this._trackCache.get(this._trackOrder[ti]);
    if (!track || (!track.active && !track.candidate)) continue;
    for (var ci = 0; ci < track.clips.length; ci++) {
      var clip = track.clips[ci];
      if (!clip.eligible) continue;
      eligibleCount++;
      var active = priority.isActive(clip);
      var interval = active ? this.options.activePollMs : this.options.normalPollMs;
      var watch = active && this.gateway.noteWatch && this.gateway.noteWatch(clip.path, clip.key);
      if (watch) interval = watch.dirty ? 0 : Math.min(1200, this.options.normalPollMs);
      var elapsed = now - clip.lastSuccessMs;
      var due = false;
      var forced = false;
      if (clip.needsRead) {
        forced = true;
        forcedPendingKeys.push(clip.key);
        // lastError 存在表示上次尝试失败（即使失败发生在 now=0），需等退避窗口
        if (clip.lastAttemptMs === 0 && !clip.lastError) due = true;
        else if ((now - clip.lastAttemptMs) >= this.options.retryMs) due = true;
      } else if (!clip.pendingMetaSig && elapsed >= interval) {
        // 元数据未稳定的片段暂停普通轮询；普通到期不进入强制待读
        due = true;
        pollDueKeys.push(clip.key);
      }
      if (!clip.needsRead) {
        if (clip.pendingMetaSig) {
          // 元数据待提交：在去抖到期时唤醒一次，避免被排除出 nextDueAt 后等下一整轮。
          var metaDueAt = clip.pendingMetaSinceMs + this.options.metaDebounceMs;
          if (nextDueAt === 0 || metaDueAt < nextDueAt) nextDueAt = metaDueAt;
        } else if (!due) {
          var dueAt = clip.lastSuccessMs + interval;
          if (nextDueAt === 0 || dueAt < nextDueAt) nextDueAt = dueAt;
        }
      }
      if (due) {
        tasks.push({
          clip: clip, track: track, active: active, forced: forced,
          lastSuccessMs: clip.lastSuccessMs, seq: seq,
        });
      }
      seq++;
    }
  }
  tasks.sort(function (a, b) {
    if (a.forced !== b.forced) return a.forced ? -1 : 1;
    // 非强制任务按绝对未读时长（lastSuccess 越旧越先）排序，而不是按轮询周期
    // 归一化后的比例：饱和时活跃片段的相对超期涨得更快，会永久压住普通片段。
    // 同未读时长才偏向活跃片段，再按遍历顺序稳定排序。
    if (!a.forced && a.lastSuccessMs !== b.lastSuccessMs) return a.lastSuccessMs - b.lastSuccessMs;
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.lastSuccessMs !== b.lastSuccessMs) return a.lastSuccessMs - b.lastSuccessMs;
    return a.seq - b.seq;
  });
  return {
    tasks: tasks,
    forcedPendingKeys: forcedPendingKeys,
    pollDueKeys: pollDueKeys,
    eligibleCount: eligibleCount,
    nextDueAt: nextDueAt,
  };
};

ScoreSync.prototype._computeBudget = function (env, eligibleCount, callStats) {
  var explicit = this.options.maxNotesReadsPerRound;
  if (explicit !== null && explicit !== undefined) {
    callStats.budget = explicit;
    callStats.cadenceMs = 0;
    return explicit;
  }
  var cadence = this._ewmaCallIntervalMs > 0 ? this._ewmaCallIntervalMs : SCORE_SYNC_DEFAULT_CADENCE_MS;
  if (env && env.callIntervalMs !== undefined && env.callIntervalMs !== null
      && isFinite(Number(env.callIntervalMs)) && Number(env.callIntervalMs) > 0) {
    cadence = Number(env.callIntervalMs);
  }
  var activePoll = this.options.activePollMs;
  var callsInWindow = activePoll / cadence;
  if (!(callsInWindow >= 1)) callsInWindow = 1;
  var target = Math.ceil(eligibleCount / callsInWindow);
  if (!isFinite(target) || target < SCORE_SYNC_MIN_BUDGET) target = SCORE_SYNC_MIN_BUDGET;
  if (target > SCORE_SYNC_MAX_BUDGET) target = SCORE_SYNC_MAX_BUDGET;
  callStats.budget = target;
  callStats.cadenceMs = cadence;
  return target;
};

ScoreSync.prototype._openBatch = function (now) {
  this._batch = { id: ++this._batchSeq, startedAt: now, epoch: this._structureEpoch };
  this.counters.batchesStarted++;
  return this._batch;
};

ScoreSync.prototype._closeBatch = function (outcome, now, callStats) {
  var b = this._batch;
  if (!b) return false;
  this._batch = null;
  if (callStats) {
    callStats.batchId = b.id;
    callStats.batchMs = Math.max(0, now - b.startedAt);
    if (outcome === 'completed') callStats.batchCompleted = true;
    else if (outcome === 'failed') callStats.batchFailed = true;
    else if (outcome === 'stale') callStats.batchStale = true;
  }
  if (outcome === 'completed') this.counters.batchesCompleted++;
  else if (outcome === 'failed') this.counters.batchesFailed++;
  else if (outcome === 'stale') this.counters.batchesStale++;
  return true;
};

ScoreSync.prototype._fillBatchStats = function (callStats, now) {
  if (this._batch) {
    callStats.batchId = this._batch.id;
    callStats.batchMs = Math.max(0, now - this._batch.startedAt);
  }
};

// 仅保存原文和轻量令牌，不引用已移除的轨道、音符或 LiveAPI 对象。
// 最多 64 份、12 Mi 个 UTF-16 码元。超大结果及非字符串走逐项比较。
ScoreSync.prototype._rememberNoteText = function (clip, text) {
  var maxChars = 12 * 1024 * 1024;
  var cache = this._noteTexts;
  if (cache.has(clip.textToken)) {
    this._noteTextChars -= cache.get(clip.textToken).length;
    cache.delete(clip.textToken);
  }
  if (!text || text.length > maxChars) return;
  while (cache.size >= 64 || this._noteTextChars + text.length > maxChars) {
    var first = cache.keys().next().value;
    this._noteTextChars -= cache.get(first).length;
    cache.delete(first);
  }
  if (!clip.textToken) clip.textToken = {};
  cache.set(clip.textToken, text);
  this._noteTextChars += text.length;
};

ScoreSync.prototype._readClipNotes = function (task, now, callStats) {
  var clip = task.clip;
  var track = task.track;
  var started = Date.now();
  callStats.notesReads++;
  if (task.forced) callStats.forcedReads++;
  else callStats.pollReads++;
  this.counters.notesReads++;
  var err = null;
  try {
    var memo = { previous: this._noteTexts.get(clip.textToken), notes: clip.hadSuccess ? clip.notes : null };
    var raw = this.gateway.getNotes(clip.path, memo);
    var unchanged = memo.hit || (clip.hadSuccess && scoreSyncNotesUnchanged(raw, clip.notes));
    if (memo.hit) this.counters.notesParseSkips++;
    if (unchanged) {
      // 快速路径：内容与上次完全相同（包括“新数组、相同内容”）。跳过规范化、排序与序列化。
      // 保留上次的规范化数组/签名作为快照数据（内容等价），不置 _stateDirty。
      callStats.notesFastSkips++;
      this.counters.notesFastSkips++;
    } else {
      // 慢路径：任意字段、note_id 或顺序变化，或首次读取。按原 v0.2 语义规范化并重算三份签名。
      var normalized = scoreSyncNormalizeNotes(raw);
      // 三份签名单趟计算，避免同一片段依次排序/序列化三次。
      var sigs = scoreSyncSignNotes(normalized);
      var sSig = sigs.score;
      var iSig = sigs.identity;
      var stSig = sigs.state;
      callStats.signatureBuilds += 3;
      this.counters.signatureBuilds += 3;
      var changed = !clip.hadSuccess || sSig !== clip.scoreNotesSig
        || iSig !== clip.identityNotesSig || stSig !== clip.stateNotesSig;
      if (changed) {
        callStats.notesChanged++;
        this.counters.notesChanged++;
      }
      clip.notes = normalized;
      clip.scoreNotesSig = sSig;
      clip.identityNotesSig = iSig;
      clip.stateNotesSig = stSig;
      callStats.notesSlowReads++;
      this.counters.notesSlowReads++;
      if (changed) this._stateDirty = true;
    }
    // 完整解析和签名都成功后才能提交，失败重试绝不拿坏 JSON 命中。
    this._rememberNoteText(clip, memo.text);
    clip.hadSuccess = true;
    clip.needsRead = false;
    clip.lastAttemptMs = now;
    clip.lastSuccessMs = now;
    clip.lastError = null;
  } catch (e) {
    err = {
      path: clip.path, scope: 'notes', trackIndex: track.index, trackKey: track.key,
      trackName: track.name, clipIndex: clip.index, clipKey: clip.key,
      error: scoreSyncErrorText(e),
    };
    clip.needsRead = true;
    clip.lastAttemptMs = now;
    clip.lastError = err;
    callStats.notesFailed++;
    this.counters.notesFailed++;
  }
  var ms = Math.max(0, Date.now() - started);
  callStats.notesMs += ms;
  if (ms > callStats.slowestNotesReadMs) callStats.slowestNotesReadMs = ms;
  return err;
};

ScoreSync.prototype._collectClipErrors = function () {
  var out = [];
  for (var ti = 0; ti < this._trackOrder.length; ti++) {
    var track = this._trackCache.get(this._trackOrder[ti]);
    if (!track) continue;
    for (var ci = 0; ci < track.clips.length; ci++) {
      var clip = track.clips[ci];
      if (clip.lastError) out.push(clip.lastError);
    }
  }
  return out;
};

// ---------- 三份签名 + 完整状态签名 ----------

ScoreSync.prototype._scoreDescriptor = function () {
  var parts = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    if (!t || !t.active) continue;
    var clipParts = [];
    for (var j = 0; j < t.clips.length; j++) {
      var c = t.clips[j];
      if (!c.eligible) continue;
      clipParts.push(JSON.stringify([c.key, c.metaSig, c.scoreNotesSig, c.hadSuccess ? 1 : 0]));
    }
    clipParts.sort();
    parts.push(JSON.stringify([t.key, t.effectiveRole, clipParts]));
  }
  parts.sort();
  return 'score:' + parts.join('|');
};

ScoreSync.prototype._identityDescriptor = function () {
  var tracks = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    var clipParts = [];
    if (t.clipState === 'active' || t.clipState === 'candidate' || t.clipState === 'retained') {
      for (var j = 0; j < t.clips.length; j++) {
        var c = t.clips[j];
        var m = c.meta;
        clipParts.push(JSON.stringify([
          m.is_midi_clip, m.muted, m.start_time, m.end_time,
          m.start_marker, m.end_marker, m.looping, m.loop_start, m.loop_end,
          c.identityNotesSig, c.hadSuccess ? 1 : 0,
        ]));
      }
      clipParts.sort();
    }
    tracks.push(JSON.stringify([
      t.key, t.declaredRole, t.roleStatus, t.pending ? 1 : 0, t.missing ? 1 : 0,
      t.effectiveRole, t.isPlayingTrack ? 1 : 0, t.isMidiTrack ? 1 : 0, clipParts,
    ]));
  }
  tracks.sort();
  return 'identity:' + tracks.join('|');
};

ScoreSync.prototype._stateDescriptor = function () {
  var tracks = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    var clips = [];
    for (var j = 0; j < t.clips.length; j++) {
      var c = t.clips[j];
      clips.push([c.key, c.metaSig, c.stateNotesSig, c.eligible ? 1 : 0, c.hadSuccess ? 1 : 0]);
    }
    tracks.push([
      t.key, t.index, t.name, t.declaredRole, t.effectiveRole, t.roleStatus,
      t.pending ? 1 : 0, t.missing ? 1 : 0, t.isPlayingTrack ? 1 : 0,
      t.isMidiTrack ? 1 : 0, t.hasMidiInput ? 1 : 0, clips,
    ]);
  }
  return 'state:' + JSON.stringify(tracks);
};

ScoreSync.prototype._buildSnapshot = function () {
  var tracks = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    var st = {
      key: t.key, index: t.index, name: t.name, role: t.effectiveRole,
      isPlayingTrack: !!t.isPlayingTrack, clips: [],
    };
    for (var j = 0; j < t.clips.length; j++) {
      var c = t.clips[j];
      var m = c.meta;
      st.clips.push({
        key: c.key,
        is_midi_clip: m.is_midi_clip, muted: m.muted,
        start_time: m.start_time, end_time: m.end_time,
        start_marker: m.start_marker, end_marker: m.end_marker,
        looping: m.looping, loop_start: m.loop_start, loop_end: m.loop_end,
        notes: c.eligible ? c.notes : [],
      });
    }
    // 身份指纹缓存键：仅由 fingerprintTrack 真正读取的 MIDI clip 元数据与身份音符内容
    // 决定（与轨名/轨序/clip key/note_id/顺序无关），供 settings-state 在未变轨上跳过重算。
    var fpParts = [];
    for (var fj = 0; fj < t.clips.length; fj++) {
      var fc = t.clips[fj];
      var fm = fc.meta;
      var fmidi = fm.is_midi_clip === 1 || fm.is_midi_clip === true || fm.is_midi_clip === '1';
      if (!fmidi) continue;
      fpParts.push(fc.metaSig + '|' + (fc.eligible ? fc.identityNotesSig : '') + '|' + (fc.hadSuccess ? 1 : 0));
    }
    fpParts.sort();
    try {
      Object.defineProperty(st, '_fpKey', {
        value: fpParts.join('\n'), enumerable: false, configurable: true,
      });
      Object.defineProperty(st, '_snapshotImmutable', {
        value: true, enumerable: false, configurable: true,
      });
    } catch (e) {
      st._fpKey = fpParts.join('\n');
      st._snapshotImmutable = true;
    }
    tracks.push(st);
  }
  return { tracks: tracks, readErrors: [], complete: true };
};

ScoreSync.prototype._buildTrackList = function () {
  var out = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    if (!t.isMidiTrack) continue;
    var midiClips = 0;
    for (var j = 0; j < t.clips.length; j++) {
      var m = t.clips[j].meta;
      if (m.is_midi_clip === 1 && m.muted === 0) midiClips++;
    }
    out.push({
      key: t.key, index: t.index, name: t.name,
      role: t.declaredRole, effectiveRole: t.effectiveRole, roleStatus: t.roleStatus,
      pending: !!t.pending, missing: !!t.missing,
      isPlayingTrack: !!t.isPlayingTrack, hasMidiInput: t.hasMidiInput ? true : false,
      clips: t.clips.length, midiClips: midiClips,
    });
  }
  return out;
};

ScoreSync.prototype._maybePublish = function (callStats) {
  if (this._published && !this._stateDirty) return scoreSyncNoFlags();
  var first = !this._published;
  var scoreSig = this._scoreDescriptor();
  var tracksList = this._buildTrackList();
  var tracksSig = JSON.stringify(tracksList);
  var identitySig = this._identityDescriptor();
  var stateSig = this._stateDescriptor();

  var scoreChanged = first || scoreSig !== this._published.scoreSig;
  var tracksChanged = first || tracksSig !== this._published.tracksSig;
  var identityChanged = first || identitySig !== this._published.identitySig;
  var stateChanged = first || scoreChanged || tracksChanged || identityChanged
    || stateSig !== this._published.stateSig;

  if (!stateChanged) {
    this._stateDirty = false;
    return scoreSyncNoFlags();
  }

  var snapshot = this._buildSnapshot();
  var trackSnapshots = {};
  for (var i = 0; i < snapshot.tracks.length; i++) {
    trackSnapshots[snapshot.tracks[i].key] = snapshot.tracks[i];
  }
  this.snapshot = snapshot;
  this.tracks = tracksList;
  this.trackSnapshots = trackSnapshots;
  if (scoreChanged) {
    this.version++;
    callStats.publishes = 1;
    this.counters.publishes++;
  }
  if (tracksChanged) this.counters.tracksChanges++;
  if (identityChanged) this.counters.identityChanges++;
  callStats.statePublishes = 1;
  this.counters.statePublishes++;
  this._published = {
    version: this.version,
    snapshot: snapshot,
    tracks: tracksList,
    trackSnapshots: trackSnapshots,
    scoreSig: scoreSig,
    tracksSig: tracksSig,
    identitySig: identitySig,
    stateSig: stateSig,
  };
  this._stateDirty = false;
  return {
    changed: scoreChanged,
    tracksChanged: tracksChanged,
    identityChanged: identityChanged,
    stateChanged: true,
  };
};

ScoreSync.prototype._cumulative = function () {
  var c = {};
  for (var k in this.counters) {
    if (Object.prototype.hasOwnProperty.call(this.counters, k)) c[k] = this.counters[k];
  }
  return c;
};

ScoreSync.prototype._finishStats = function (callStats, syncStarted, now) {
  this._fillBatchStats(callStats, now);
  callStats.durationMs = Math.max(0, Date.now() - syncStarted);
  callStats.cumulative = this._cumulative();
  return callStats;
};

ScoreSync.prototype._result = function (complete, flags, readErrors, stats, busies) {
  return {
    complete: complete,
    changed: !!flags.changed,
    version: this.version,
    snapshot: this.snapshot,
    tracks: this.tracks,
    trackSnapshots: this.trackSnapshots,
    tracksChanged: !!flags.tracksChanged,
    identityChanged: !!flags.identityChanged,
    stateChanged: !!flags.stateChanged,
    readErrors: readErrors || [],
    stats: stats,
    busies: busies || [],
  };
};

ScoreSync.prototype.sync = function (now, env) {
  if (now === null || now === undefined) now = Date.now();
  now = Number(now);
  if (!isFinite(now)) now = Date.now();
  env = env || {};
  var syncStarted = Date.now();
  this.counters.syncs++;

  // 调用节奏估计：优先 env.callIntervalMs；否则最近 sync 间隔滑动平均
  if (this._lastSyncAtMs !== null) {
    var dt = now - this._lastSyncAtMs;
    if (dt > 0 && dt <= 60000) {
      if (this._ewmaCallIntervalMs > 0) this._ewmaCallIntervalMs = this._ewmaCallIntervalMs * 0.5 + dt * 0.5;
      else this._ewmaCallIntervalMs = dt;
    }
  }
  this._lastSyncAtMs = now;

  var callStats = {
    metaReads: 0, notesReads: 0, notesFailed: 0, notesChanged: 0,
    notesFastSkips: 0, notesSlowReads: 0, signatureBuilds: 0, budgetExhausted: false,
    forcedReads: 0, pollReads: 0,
    clipsEligible: 0, clipsPending: 0, pollsPending: 0,
    nextDueAt: 0,
    budget: 0, cadenceMs: 0,
    publishes: 0, statePublishes: 0,
    metaMs: 0, notesMs: 0, slowestNotesReadMs: 0, durationMs: 0,
    batchId: 0, batchMs: 0, batchCompleted: false, batchFailed: false, batchStale: false,
    candidatesConsumed: 0,
  };
  var roles = env.roles !== undefined ? env.roles : this.roles;
  var scan = this._scanStructure(roles);
  callStats.metaReads = scan.metaReads;
  callStats.metaMs = scan.ms;
  this.counters.metaReads += scan.metaReads;
  var priority = this._clipPriority(env);

  if (scan.errors.length) {
    if (this._batch) this._closeBatch('failed', now, callStats);
    var stateErr = this._pendingState(now, priority);
    callStats.clipsEligible = stateErr.eligibleCount;
    callStats.clipsPending = stateErr.forcedPendingKeys.length;
    callStats.pollsPending = stateErr.pollDueKeys.length;
    callStats.nextDueAt = stateErr.nextDueAt;
    var errList = scan.errors.concat(this._collectClipErrors());
    this._finishStats(callStats, syncStarted, now);
    return this._result(false, scoreSyncNoFlags(), errList, callStats, stateErr.forcedPendingKeys);
  }

  this._commitStructure(scan, now, callStats);
  var before = this._pendingState(now, priority);
  callStats.clipsEligible = before.eligibleCount;
  var budget = this._computeBudget(env, before.eligibleCount, callStats);

  if (before.tasks.length && budget > 0) {
    var attempted = 0;
    for (var i = 0; i < before.tasks.length && attempted < budget; i++) {
      var budgetMs = Number(env.budgetMs !== undefined && env.budgetMs !== null ? env.budgetMs : this.options.budgetMs) || 0;
      if (budgetMs > 0 && attempted > 0 && (Date.now() - syncStarted) >= budgetMs) {
        callStats.budgetExhausted = true;
        break;
      }
      var task = before.tasks[i];
      if (!task.clip.eligible) continue;
      if (task.forced && !this._batch) this._openBatch(now);
      attempted++;
      var err = this._readClipNotes(task, now, callStats);
      if (err) {
        // 失败即作废当前批次；不发布半成品，剩余强制片段留到下一轮/退避后重试
        if (!this._batch) this._openBatch(now);
        this._closeBatch('failed', now, callStats);
        break;
      }
    }
  }

  var after = this._pendingState(now, priority);
  var clipErrors = this._collectClipErrors();
  callStats.clipsPending = after.forcedPendingKeys.length;
  callStats.pollsPending = after.pollDueKeys.length;
  callStats.nextDueAt = after.nextDueAt;
  // 发布门：只看向待强制读取的片段 + 未解决读取错误；普通到期不阻塞
  var complete = after.forcedPendingKeys.length === 0 && clipErrors.length === 0;

  if (!complete) {
    this._finishStats(callStats, syncStarted, now);
    return this._result(false, scoreSyncNoFlags(), clipErrors, callStats, after.forcedPendingKeys);
  }

  if (this._batch) this._closeBatch('completed', now, callStats);
  var flags = this._maybePublish(callStats);

  // 一次性候选键：完整一轮无强制待读/错误后自动清空（不自动重加）
  if (this._hasCandidateKeys()) {
    var consumed = 0;
    for (var ck in this._candidateKeys) {
      if (Object.prototype.hasOwnProperty.call(this._candidateKeys, ck)) consumed++;
    }
    this._candidateKeys = {};
    this._candidateRefreshKeys = {};
    callStats.candidatesConsumed = consumed;
  }

  this._finishStats(callStats, syncStarted, now);
  return this._result(true, flags, [], callStats, []);
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ScoreSync: ScoreSync,
    SCORE_SYNC_DEFAULTS: SCORE_SYNC_DEFAULTS,
    scoreSyncNormalizeNotes: scoreSyncNormalizeNotes,
    scoreSyncNotesSig: scoreSyncNotesSig,
    scoreSyncIdentityNotesSig: scoreSyncIdentityNotesSig,
    scoreSyncStateNotesSig: scoreSyncStateNotesSig,
    scoreSyncNotesUnchanged: scoreSyncNotesUnchanged,
  };
}


/* ===== scheduler.js ===== */
'use strict';

/*
 * 示范/伴弹调度器（纯逻辑，无 Max 依赖）。
 *
 * 时间坐标只用 Live Arrangement 拍位；由调用方每次轮询传入 Transport 拍位快照。
 * 负责：
 *  - 正常前进时按目标 onset 触发、到 endBeat 释放
 *  - 策略/角色切换、谱面同步时释放不再允许或已变化的活动示范音
 *  - 播放开始/暂停/停止/Arrangement loop 折返/定位时的释放与“不追补、不重触发长音”
 *  - 所有生成/释放都经 MidiArbiter，遵守方案 B 来源计数
 *
 * 性能：目标数组按引用缓存排序索引；每 tick 用二分定位起音区间，不再全量建 Map/扫描。
 */

var SCHED_EPS = 1e-9;
var SCHED_GAP_MS = 100;

function schedNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function schedBool(v) {
  return v === true || v === 1 || v === '1';
}

function schedIsArrangementLoop(transport) {
  if (!transport || !schedBool(transport.loop)) return null;
  var start = schedNum(transport.loopStart, NaN);
  var end = schedNum(transport.loopEnd, NaN);
  if (!isFinite(start) || !isFinite(end) || !(end - start > SCHED_EPS)) return null;
  return { start: start, end: end };
}

function DemoScheduler(arbiter, options) {
  options = options || {};
  this.arbiter = arbiter;
  this.channel = (options.channel !== undefined) ? (options.channel & 0x0F) : 0;
  this.active = new Map(); // targetId -> voice
  this.prevBeat = null;
  this.prevWallMs = null;
  this.wasPlaying = false;
  this._roleReadyBeats = null;
  this.hasSample = false;
  this.gapMs = Number(options.gapMs) > 0 ? Number(options.gapMs) : SCHED_GAP_MS;

  // 目标缓存（按 targets 数组引用失效）
  this._targetsRef = null;
  this._sorted = [];
  this._targetIndex = null; // id -> target，仅活动声部非空时按需构建

  this.stats = {
    triggered: 0,
    released: 0,
    skippedShort: 0,
    discontinuities: 0,
    wraps: 0,
    locates: 0,
  };
}

DemoScheduler.prototype._prepareTargets = function (targets) {
  if (this._targetsRef === targets) return;
  this._targetsRef = targets;
  this._targetIndex = null;
  // buildArrangementTargets 已经按 onset→pitch→id 排序；每次发布先 O(n) 验证，
  // 已有序则直接共享该数组，不再复制和重排全曲。旧手工构造/未排序输入才回退排序。
  var sorted = true;
  for (var i = 1; i < targets.length; i++) {
    if (schedCompareTargets(targets[i - 1], targets[i]) > 0) { sorted = false; break; }
  }
  this._sorted = sorted ? targets : targets.slice().sort(schedCompareTargets);
};

function schedCompareTargets(a, b) {
  if (!a || !b) return 0;
  if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;
  if (a.pitch !== b.pitch) return a.pitch - b.pitch;
  var ai = String(a.id), bi = String(b.id);
  return ai < bi ? -1 : (ai > bi ? 1 : 0);
}

DemoScheduler.prototype._getTargetIndex = function () {
  if (this._targetIndex) return this._targetIndex;
  var map = new Map();
  for (var i = 0; i < this._sorted.length; i++) {
    var t = this._sorted[i];
    if (t) map.set(t.id, t);
  }
  this._targetIndex = map;
  return map;
};

DemoScheduler.prototype._lowerBound = function (onsetBeat) {
  var a = this._sorted;
  var lo = 0, hi = a.length;
  while (lo < hi) {
    var mid = (lo + hi) >> 1;
    if (a[mid].onsetBeat < onsetBeat - 1e-12) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

DemoScheduler.prototype._releaseVoice = function (voice, out, events, reason) {
  if (!this.active.has(voice.targetId)) return;
  this.active.delete(voice.targetId);
  var bytes = this.arbiter.demoNoteOff(this.channel, voice.pitch);
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
  events.push({
    type: 'off',
    reason: reason || 'end',
    targetId: voice.targetId,
    pitch: voice.pitch,
    role: voice.role,
    beat: voice.endBeat,
  });
  this.stats.released++;
};

DemoScheduler.prototype._releaseAll = function (out, events, reason) {
  var voices = Array.from(this.active.values());
  voices.sort(function (a, b) {
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    return a.targetId < b.targetId ? -1 : (a.targetId > b.targetId ? 1 : 0);
  });
  for (var i = 0; i < voices.length; i++) this._releaseVoice(voices[i], out, events, reason);
};

// 同一心跳前可能连续修改多个角色，分别保留各轨最近一次就绪位置。
DemoScheduler.prototype.markTracksReady = function (keys, beat) {
  if (!this._roleReadyBeats) this._roleReadyBeats = new Map();
  for (var i = 0; i < keys.length; i++) this._roleReadyBeats.set(keys[i], beat);
};

DemoScheduler.prototype._trigger = function (target, out, events, nowBeat, skipEnded, readyBeats) {
  if (this.active.has(target.id)) return false;
  if (readyBeats && readyBeats.has(target.trackKey)) {
    var ready = readyBeats.get(target.trackKey);
    // 读拍失败时从当前拍加入；已循环折返时不沿用上一圈的下界。
    if (ready === null) ready = nowBeat;
    if (ready <= nowBeat + SCHED_EPS && target.onsetBeat < ready - SCHED_EPS) return false;
  }
  if (skipEnded && target.endBeat <= nowBeat + SCHED_EPS) {
    this.stats.skippedShort++;
    return false;
  }
  var bytes = this.arbiter.demoNoteOn(this.channel, target.pitch, target.velocity);
  for (var i = 0; i < bytes.length; i++) out.push(bytes[i]);
  var voice = {
    targetId: target.id,
    trackKey: target.trackKey,
    role: target.role,
    pitch: target.pitch,
    onsetBeat: target.onsetBeat,
    endBeat: target.endBeat,
    velocity: target.velocity,
  };
  this.active.set(target.id, voice);
  events.push({
    type: 'on',
    targetId: target.id,
    pitch: target.pitch,
    role: target.role,
    beat: target.onsetBeat,
    endBeat: target.endBeat,
  });
  this.stats.triggered++;
  return true;
};

/*
 * 与最新谱面索引/策略同步活动示范：
 *  - 目标消失、角色不再允许、音高或起音被改动 → 立即释放该活动音（不保留幽灵音）
 *  - 仅时值变化且 id/音高/起音一致 → 更新结束拍；若已过新结束拍则释放
 *  - 新目标不追补已经越过的起音（不在这里触发）
 */
DemoScheduler.prototype._syncActive = function (allowedRoleSet, beat, out, events) {
  if (this.active.size === 0) return;
  var targetsById = this._getTargetIndex();
  var voices = Array.from(this.active.values());
  for (var i = 0; i < voices.length; i++) {
    var v = voices[i];
    var t = targetsById.get(v.targetId);
    if (!t || !allowedRoleSet[t.role] || t.pitch !== v.pitch
        || Math.abs(t.onsetBeat - v.onsetBeat) > 1e-6) {
      this._releaseVoice(v, out, events, 'sync');
      continue;
    }
    v.role = t.role;
    v.velocity = t.velocity;
    v.endBeat = t.endBeat;
    if (v.endBeat <= beat + SCHED_EPS) {
      this._releaseVoice(v, out, events, 'end');
    }
  }
};

/*
 * 处理一次轮询。
 * transport: { beat, bpm, playing, wallMs, loop, loopStart, loopEnd }
 * targets:   当前只读目标索引（数组）
 * allowedRoles: 允许设备自动演奏的角色数组（策略的 autoRoles；空数组=停止自动演奏）
 * 返回 { bytes: [midi bytes...], events: [...], discontinuity, jumpKind }
 */
DemoScheduler.prototype.update = function (transport, targets, allowedRoles) {
  var out = [];
  var events = [];
  var beat = schedNum(transport && transport.beat, 0);
  var bpm = schedNum(transport && transport.bpm, 120);
  if (!(bpm > 0)) bpm = 120;
  var wallMs = schedNum(transport && transport.wallMs, 0);
  var playing = schedBool(transport && transport.playing);
  var readyBeats = this._roleReadyBeats;
  this._roleReadyBeats = null;
  targets = targets || [];
  allowedRoles = allowedRoles || [];

  // 停止/暂停：释放全部示范活动音，现场输入由 core 继续转发；不触碰目标索引
  if (!playing) {
    if (this.wasPlaying || this.active.size > 0) {
      this._releaseAll(out, events, 'stop');
    }
    this.prevBeat = beat;
    this.prevWallMs = wallMs;
    this.wasPlaying = false;
    this.hasSample = true;
    return { bytes: out, events: events, discontinuity: false, jumpKind: null };
  }

  this._prepareTargets(targets);

  var allowedRoleSet = {};
  for (var r = 0; r < allowedRoles.length; r++) allowedRoleSet[allowedRoles[r]] = true;

  // 先按最新策略/谱面释放不再允许或已变化的示范音
  this._syncActive(allowedRoleSet, beat, out, events);

  var loop = schedIsArrangementLoop(transport);
  var discontinuity = false;
  var jumpKind = null;
  var lowerBound = beat;
  var upperBound = beat;
  var expectedAdvance = 0;

  if (!this.hasSample) {
    // 设备首次看到播放：只允许恰好位于当前位置的起音
    discontinuity = true;
    jumpKind = 'start';
    lowerBound = beat;
    if (this.active.size > 0) this._releaseAll(out, events, 'start');
  } else if (!this.wasPlaying) {
    // 从停止/暂停恢复：区分原位恢复与换位置起播
    expectedAdvance = Math.max(0, wallMs - (this.prevWallMs === null ? wallMs : this.prevWallMs)) * bpm / 60000;
    discontinuity = true;
    jumpKind = 'resume';
    var resumeWallDelta = this.prevWallMs === null ? 0 : Math.max(0, wallMs - this.prevWallMs);
    // 拍位轮询自身可延迟约一个保护窗口的一半（核心停播 20ms 查 is_playing）。
    // 只有从上一停播位置继续向前不超过这段检测余量时才按“原位恢复”处理。
    var resumeSlackBeats = Math.min(0.25, Math.max(0.02, (this.gapMs * bpm / 60000) * 0.5));
    if (this.prevBeat !== null && resumeWallDelta <= this.gapMs
        && beat >= this.prevBeat - 1e-9
        && beat - this.prevBeat <= expectedAdvance + resumeSlackBeats) {
      // 位置基本未变：原位恢复，含恰好等于暂停位置的起音
      lowerBound = this.prevBeat;
      upperBound = beat;
    } else {
      // 停止期间被定位/换位置：只回溯本次起播采样已经走过的极小墙钟窗口
      // （最多 gapMs），让“停在 8 后从 0 起播、第一帧在 0.002”仍触发首音；
      // 不会追补跨越中途的长音。恢复前已有长间隔或失联重同步则只认当前拍位。
      lowerBound = (this.prevBeat !== null && resumeWallDelta <= this.gapMs)
        ? beat - expectedAdvance - resumeSlackBeats - 1e-6
        : beat;
      upperBound = beat;
      this.relocated = true;
    }
    if (this.active.size > 0) this._releaseAll(out, events, 'resume');
  } else {
    expectedAdvance = Math.max(0, wallMs - this.prevWallMs) * bpm / 60000;
    var playWallDelta = Math.max(0, wallMs - this.prevWallMs);
    var delta = beat - this.prevBeat;
    var wrapTolerance = Math.max(expectedAdvance * 1.5 + 0.06, 0.06);
    var isWrap = delta < -1e-9 && loop !== null
      && this.prevBeat >= loop.start - SCHED_EPS && this.prevBeat <= loop.end + 0.001
      && this.prevBeat >= loop.end - wrapTolerance
      && beat >= loop.start - 1e-6 && beat <= loop.start + wrapTolerance;

    if (playWallDelta > this.gapMs) {
      // PRD2 §7.3：相邻播放调度样本超阈值，视为失去连续性。先丢弃积压和旧自动音，
      // 只允许恰好在当前位置的新起音；不能把长间隔当正常前进，也不能按跨越距离补发。
      discontinuity = true;
      jumpKind = 'gap';
      lowerBound = beat;
      upperBound = beat;
      this.stats.gaps = (this.stats.gaps || 0) + 1;
      this.stats.skippedGap = (this.stats.skippedGap || 0) + 1;
      this._releaseAll(out, events, 'gap');
    } else if (isWrap) {
      // 真实 Arrangement loop 折返：释放上一轮全部示范音，再从循环左边界处理到当前拍位
      discontinuity = true;
      jumpKind = 'wrap';
      this.stats.wraps++;
      lowerBound = loop.start;
      upperBound = beat;
      this._releaseAll(out, events, 'wrap');
    } else if (delta < -1e-9) {
      // 非折返的后退（关闭循环时向后定位/跳转）：释放全部，不追补
      discontinuity = true;
      jumpKind = 'locate';
      this.stats.locates++;
      lowerBound = beat;
      upperBound = beat;
      this._releaseAll(out, events, 'locate');
    } else if (delta > expectedAdvance * 1.5 + 0.05) {
      // 播放中向前定位/跳转：释放全部活动音，不追补已越过的起音
      discontinuity = true;
      jumpKind = 'locate';
      this.stats.locates++;
      lowerBound = beat;
      upperBound = beat;
      this._releaseAll(out, events, 'locate');
    }
  }

  if (discontinuity) {
    this.stats.discontinuities++;
    // 区间 [lowerBound, upperBound] 内、且尚未结束的起音触发（按排序索引）
    var startI = this._lowerBound(lowerBound - 1e-6);
    for (var k = startI; k < this._sorted.length; k++) {
      var tg = this._sorted[k];
      if (!tg) continue;
      if (tg.onsetBeat > upperBound + 1e-6) break;
      if (!allowedRoleSet[tg.role]) continue;
      if (tg.onsetBeat < lowerBound - 1e-6) continue;
      // 循环有效区为 [loopStart, loopEnd)；折返时不处理循环右边界及之外的起音
      if (jumpKind === 'wrap' && loop && tg.onsetBeat >= loop.end - SCHED_EPS) continue;
      if (tg.endBeat <= beat + SCHED_EPS) {
        this.stats.skippedShort++;
        continue;
      }
      this._trigger(tg, out, events, beat, true, readyBeats);
    }
  } else {
    // 正常前进：合并按拍排序的“到达结束拍释放”和“区间内起音触发”
    var due = [];
    this.active.forEach(function (v) {
      if (v.endBeat <= beat + SCHED_EPS) {
        due.push({ kind: 'release', beat: v.endBeat, voice: v, order: 0 });
      }
    });
    var startN = this._lowerBound(this.prevBeat);
    for (var k2 = startN; k2 < this._sorted.length; k2++) {
      var tgt = this._sorted[k2];
      if (!tgt) continue;
      if (tgt.onsetBeat > beat + SCHED_EPS) break;
      if (tgt.onsetBeat <= this.prevBeat + SCHED_EPS) continue;
      if (!allowedRoleSet[tgt.role]) continue;
      if (loop && tgt.onsetBeat >= loop.end - SCHED_EPS) continue; // 循环右边界开区间
      due.push({ kind: 'onset', beat: tgt.onsetBeat, target: tgt, order: 1 });
    }
    due.sort(function (a, b) {
      if (a.beat !== b.beat) return a.beat - b.beat;
      if (a.order !== b.order) return a.order - b.order;
      if (a.kind === 'onset' && b.kind === 'onset') {
        if (a.target.pitch !== b.target.pitch) return a.target.pitch - b.target.pitch;
        return a.target.id < b.target.id ? -1 : (a.target.id > b.target.id ? 1 : 0);
      }
      if (a.kind === 'release' && b.kind === 'release') {
        if (a.voice.pitch !== b.voice.pitch) return a.voice.pitch - b.voice.pitch;
        return a.voice.targetId < b.voice.targetId ? -1 : (a.voice.targetId > b.voice.targetId ? 1 : 0);
      }
      return 0;
    });
    for (var d = 0; d < due.length; d++) {
      var ev = due[d];
      if (ev.kind === 'release') {
        // 可能已在 sync/前面事件中被移除；_releaseVoice 自带存在性检查
        this._releaseVoice(ev.voice, out, events, 'end');
      } else {
        this._trigger(ev.target, out, events, beat, false, readyBeats);
      }
    }
    // 若某个起音后的目标在同一次轮询内已经结束（极短音或大 tick 间隔），立即释放
    if (this.active.size > 0) {
      var ended = [];
      this.active.forEach(function (v2) {
        if (v2.endBeat <= beat + SCHED_EPS) ended.push(v2);
      });
      for (var e = 0; e < ended.length; e++) this._releaseVoice(ended[e], out, events, 'end');
    }
  }

  this.prevBeat = beat;
  this.prevWallMs = wallMs;
  this.wasPlaying = true;
  this.hasSample = true;
  var relocated = !!this.relocated;
  this.relocated = false;
  return {
    bytes: out,
    events: events,
    discontinuity: discontinuity,
    jumpKind: discontinuity ? jumpKind : null,
    relocated: relocated,
  };
};

// 释放全部示范活动音（用于 panic/策略停止；不改变 transport 跟踪状态）
DemoScheduler.prototype.releaseAllNow = function (reason) {
  var out = [];
  var events = [];
  this._releaseAll(out, events, reason || 'manual');
  return { bytes: out, events: events };
};

// Transport 失效：释放全部示范音并丢弃播放位置连续性；恢复后从当前位置起音，不追补失联期间事件
DemoScheduler.prototype.transportLost = function (reason) {
  var out = [];
  var events = [];
  this._releaseAll(out, events, reason || 'transport_lost');
  this.prevBeat = null;
  this.prevWallMs = null;
  this.wasPlaying = false;
  this._roleReadyBeats = null;
  this.hasSample = true;
  return { bytes: out, events: events };
};

DemoScheduler.prototype.getActiveVoices = function () {
  return Array.from(this.active.values());
};

// 仅释放指定轨道上的活动自动音：角色重配未完成时保留未变声部的长音。
DemoScheduler.prototype.releaseTracksNow = function (blockedTrackKeys, reason) {
  var out = [];
  var events = [];
  if (!blockedTrackKeys || blockedTrackKeys.size === 0 || this.active.size === 0) {
    return { bytes: out, events: events };
  }
  var voices = [];
  this.active.forEach(function (v) {
    if (blockedTrackKeys.has(String(v.trackKey))) voices.push(v);
  });
  voices.sort(function (a, b) {
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    return a.targetId < b.targetId ? -1 : (a.targetId > b.targetId ? 1 : 0);
  });
  for (var i = 0; i < voices.length; i++) {
    this._releaseVoice(voices[i], out, events, reason || 'role_change');
  }
  return { bytes: out, events: events };
};

// 仅在外部已完成统一清理（如 panic）时丢弃活动表，不额外发 Note Off
DemoScheduler.prototype.clearActive = function () {
  this.active.clear();
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { DemoScheduler: DemoScheduler };
}


/* ===== judge.js ===== */
'use strict';

/*
 * 命中 / 早晚判定（PRD2 §05）。
 *
 * 输入候选由调用方的窗口索引提供（已经限定练习手、音高、循环轮次）；
 * 本类不扫描全曲。偏差：
 *   adjusted = (liveBeat − target.onsetBeat) × 60000 / BPM − calibrationMs
 *
 * 口径：
 *   |d| ≤ hitMs            → hit（消耗该次目标出现）
 *   d 在早晚窗内           → early / late（accent=true；不消耗）
 *   −max(400,早晚窗) ≤ d < −早晚窗 → early（accent=false；只有双折角，不消耗）
 *   超过早晚窗、正偏差       → 只有 liveBeat 正处在同音高长音内时给 soft late 双折角
 *   其余                    → none
 *
 * 命中身份由 occurrenceKey 区分（循环不同轮次、同一目标的基础 id 不互相遮蔽）；
 * 目标覆盖 quantity/late 与 hit 的区分。时间必须在起音到达时估算，禁止用绘制时间。
 */

var JUDGE_EPS = 1e-9;
var JUDGE_EARLY_FLOOR_MS = 400;

function jNum(v, fallback) {
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function Judge() {
  this.hitIds = new Set();
  this.lastKey = null;
}

function occurrenceKeyOf(t) {
  if (!t) return '';
  if (t.occurrenceKey !== undefined && t.occurrenceKey !== null) return String(t.occurrenceKey);
  if (t.key !== undefined && t.key !== null) return String(t.key);
  return String(t.id);
}

function targetOrderOf(t, fallback) {
  if (t && typeof t.order === 'number' && isFinite(t.order)) return t.order;
  if (t && typeof t._order === 'number' && isFinite(t._order)) return t._order;
  return fallback;
}

Judge.prototype.reset = function () {
  this.hitIds.clear();
  this.lastKey = null;
};

Judge.prototype.hasHit = function (key) {
  return this.hitIds.has(String(key));
};

/*
 * 保持命中记录有界：只保留 validKeys 中仍存在的 occurrence。
 * 调用方在谱面/手部/循环范围改变时显式 reset；平时可在记录较多时调用。
 */
Judge.prototype.retain = function (validKeys) {
  if (!this.hitIds.size) return;
  var keep = validKeys instanceof Set ? validKeys : new Set(validKeys || []);
  var next = new Set();
  this.hitIds.forEach(function (k) { if (keep.has(k)) next.add(k); });
  this.hitIds = next;
  if (this.lastKey !== null && !next.has(this.lastKey)) this.lastKey = null;
};

/*
 * 循环轮次消费记录的有界清理：只保留绝对轮次 >= minCycle 的键与非轮次键。
 * 折返后旧轮次键不再可能匹配；提前命中的下一轮键（更大轮次）继续保留。
 */
Judge.prototype.dropCyclesBefore = function (minCycle) {
  if (!this.hitIds.size) return;
  var next = new Set();
  this.hitIds.forEach(function (k) {
    var at = k.lastIndexOf('@');
    if (at < 0) { next.add(k); return; }
    var c = Number(k.slice(at + 1));
    if (!isFinite(c) || c >= minCycle) next.add(k);
  });
  this.hitIds = next;
  if (this.lastKey !== null && !next.has(this.lastKey)) this.lastKey = null;
};

Judge.prototype.evaluate = function (input) {
  if (!input || input.playing === false) return { kind: 'none' };
  var pitch = jNum(input.pitch, NaN);
  var liveBeat = jNum(input.liveBeat, NaN);
  if (!isFinite(pitch) || !isFinite(liveBeat)) return { kind: 'none' };
  var bpm = jNum(input.bpm, 120);
  if (!(bpm > 0)) bpm = 120;
  var hitMs = Math.max(0, jNum(input.hitMs, 40));
  var earlyLateMs = Math.max(hitMs, jNum(input.earlyLateMs, 150));
  var calibrationMs = jNum(input.calibrationMs, 0);
  var earlyMaxMs = Math.max(JUDGE_EARLY_FLOOR_MS, earlyLateMs);
  var targets = input.targets || [];

  var best = null;
  var bestAbs = Infinity;
  var bestDelta = 0;
  var bestMeasured = 0;
  var bestOrder = Infinity;
  var bestIndex = -1;

  for (var i = 0; i < targets.length; i++) {
    var t = targets[i];
    if (!t || t.pitch !== pitch) continue;
    var key = occurrenceKeyOf(t);
    if (this.hitIds.has(key)) continue;
    var measured = (liveBeat - t.onsetBeat) * 60000 / bpm;
    var adjusted = measured - calibrationMs;
    var abs = Math.abs(adjusted);
    // 只让能参与起音提示的候选进入最近匹配；过远的候选不会挡掉合法目标。
    if (adjusted >= 0 && adjusted > earlyLateMs + JUDGE_EPS) continue;
    if (adjusted < 0 && -adjusted > earlyMaxMs + JUDGE_EPS) continue;
    var order = targetOrderOf(t, i);
    var better = abs < bestAbs - 1e-12;
    if (!better && Math.abs(abs - bestAbs) <= 1e-12 && best) {
      var earlierOnset = t.onsetBeat < best.onsetBeat - 1e-12;
      var sameOnset = Math.abs(t.onsetBeat - best.onsetBeat) <= 1e-12;
      if (earlierOnset || (sameOnset && order < bestOrder - 1e-12)) better = true;
      if (sameOnset && Math.abs(order - bestOrder) <= 1e-12 && i < bestIndex) better = true;
    }
    if (better) {
      best = t;
      bestAbs = abs;
      bestDelta = adjusted;
      bestMeasured = measured;
      bestOrder = order;
      bestIndex = i;
      var bestKey = key;
      void bestKey;
    }
  }

  if (best) {
    var bestOccKey = occurrenceKeyOf(best);
    var base = {
      targetId: best.id,
      occurrenceKey: bestOccKey,
      roundIndex: best.roundIndex,
      target: best,
      pitch: pitch,
      deltaMs: bestDelta,
      measuredMs: bestMeasured,
      calibrationMs: calibrationMs,
    };
    if (bestAbs <= hitMs + JUDGE_EPS) {
      this.hitIds.add(bestOccKey);
      this.lastKey = bestOccKey;
      return Object.assign({ kind: 'hit', accent: true, hit: true }, base);
    }
    if (bestDelta < 0) {
      return Object.assign({
        kind: 'early',
        accent: -bestDelta <= earlyLateMs + JUDGE_EPS,
        hit: false,
      }, base);
    }
    if (bestDelta <= earlyLateMs + JUDGE_EPS) {
      return Object.assign({ kind: 'late', accent: true, hit: false }, base);
    }
  }

  // 过晚补按：同音高长音此刻正穿过判定线，只给向下折角，不算命中也不消耗。
  // 即使该 occurrence 已经命中过，仍允许此持续音提示（再次起音不是命中奖励）。
  var overlaps = input.lateOverlapTargets !== undefined ? input.lateOverlapTargets : targets;
  var soft = null;
  var softDist = Infinity;
  var softOrder = Infinity;
  for (var s = 0; s < overlaps.length; s++) {
    var ot = overlaps[s];
    if (!ot || ot.pitch !== pitch) continue;
    var overKey = occurrenceKeyOf(ot);
    if (overKey === this.lastKey && this.hitIds.has(overKey)) {
      // 已命中的同一持续音不再显示新的"补按"向下折角；保持持续重合即可。
      // 若用户在同一长音内再次起音，PRD 只要求"可给"向下折角，故不阻止。
    }
    var oMeasured = (liveBeat - ot.onsetBeat) * 60000 / bpm;
    var oAdjusted = oMeasured - calibrationMs;
    if (oAdjusted <= earlyLateMs + JUDGE_EPS) continue;
    // 仅当实际起音点落在长音 [onset,end) 内（不是按调整后的偏差判断）。
    if (!(liveBeat >= ot.onsetBeat - JUDGE_EPS && liveBeat < ot.endBeat - JUDGE_EPS)) continue;
    var dist = oAdjusted;
    var oOrder = targetOrderOf(ot, s);
    if (dist < softDist - 1e-12 || (Math.abs(dist - softDist) <= 1e-12 && (ot.onsetBeat < (soft && soft.onsetBeat || Infinity) || (soft && Math.abs(ot.onsetBeat - soft.onsetBeat) <= 1e-12 && oOrder < softOrder)))) {
      soft = ot;
      softDist = dist;
      softOrder = oOrder;
    }
  }
  if (soft) {
    var softKey = occurrenceKeyOf(soft);
    return {
      kind: 'late',
      accent: false,
      hit: false,
      overlapLate: true,
      targetId: soft.id,
      occurrenceKey: softKey,
      roundIndex: soft.roundIndex,
      target: soft,
      pitch: pitch,
      deltaMs: (liveBeat - soft.onsetBeat) * 60000 / bpm - calibrationMs,
      measuredMs: (liveBeat - soft.onsetBeat) * 60000 / bpm,
      calibrationMs: calibrationMs,
    };
  }

  return { kind: 'none' };
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Judge: Judge, occurrenceKeyOf: occurrenceKeyOf, JUDGE_EARLY_FLOOR_MS: JUDGE_EARLY_FLOOR_MS };
}


/* ===== practice-engine.js ===== */
'use strict';

/*
 * PracticeEngine：纯逻辑演奏状态机（PRD2 改造）。
 *
 * 负责：MIDI 透传与来源仲裁、示范调度、按窗口候选判定、逐键起音反馈、
 * 持续重合、恢复自动演奏闸门、状态文案。不依赖 Max，可在 Node 完整测试；
 * max-core 只负责 Max I/O、LOM、持久化与可见性/运行资格适配。
 */

var __PRACTICE_ENGINE_NODE_DEPS__ = null;

var PE_FEEDBACK_TOTAL_MS = 960;
var PE_GAP_FLOOR_MS = 100;
var PE_EPS = 1e-9;

function PracticeEngine(options) {
  options = options || {};
  var D = __PRACTICE_ENGINE_NODE_DEPS__ || {
    normalizeSettings: normalizeSettings,
    computePolicy: computePolicy,
    MidiArbiter: MidiArbiter,
    MidiStreamParser: MidiStreamParser,
    isNoteAttack: isNoteAttack,
    isNoteRelease: isNoteRelease,
    DemoScheduler: DemoScheduler,
    Judge: Judge,
    buildArrangementTargets: buildArrangementTargets,
    updateRangeCounts: updateRangeCounts,
    countTargetsByRole: countTargetsByRole,
    TargetIndex: TargetIndex,
  };
  this._D = D;
  this.settings = D.normalizeSettings(options.settings || {});
  this.policy = D.computePolicy(this.settings);
  this.arbiter = new D.MidiArbiter();
  this.parser = new D.MidiStreamParser();
  this.scheduler = new D.DemoScheduler(this.arbiter, { channel: 0, gapMs: options.gapMs });
  this.judge = new D.Judge();
  this.index = { targets: [], counts: null, issues: [] };
  this._targetCache = null;
  // 角色切换尚未完成时，仅从调度目标中屏蔽发生变化的轨道；UI/判定索引
  // 仍保留上一完整快照，未变轨道的活动声部与后续起音不受影响。
  this._roleTargets = null;
  this._roleTrackSig = '';
  this.targetIndex = new D.TargetIndex([]);
  this.visibleIndex = new D.TargetIndex([]);
  this.visibleTargets = [];
  this.hiddenUnsplit = 0;
  this.scoreVersion = 0;
  this._indexRebuildPending = false;
  this.transport = {
    beat: 0, bpm: 120, playing: false, wallMs: 0,
    loop: false, loopStart: 0, loopEnd: 0, valid: false,
  };
  this.receivedLive = false;
  this.lastJudgment = { kind: 'none' };
  this.autoSuspended = false;
  this.suspendReason = '';
  // 'open' = 正常跟随开关；'waitStart' = 已保存的自动演奏偏好，等下一次用户起播才放行。
  this.autoGate = 'open';
  this.sawStopped = false;
  this.feedbackEpoch = 0;
  this._onsetSeq = 0;
  this._onsetByPitch = {};
  this._wasPlaying = false;
  this.loopCycle = 0;
  this.stats = {
    liveNoteOn: 0, liveNoteOff: 0, cc: 0, other: 0,
    demoOn: 0, demoOff: 0, hits: 0, early: 0, late: 0, suspended: 0,
    softEarly: 0, softLate: 0, resyncs: 0, droppedFeedback: 0,
  };
}

PracticeEngine.prototype._refreshDerived = function () {
  var policy = this.policy;
  var allVisible = policy.visibleRoles.indexOf('left') >= 0
    && policy.visibleRoles.indexOf('right') >= 0
    && policy.visibleRoles.indexOf('unsplit') >= 0;
  var visible;
  if (allVisible) {
    visible = this.index.targets;
  } else {
    visible = [];
    for (var i = 0; i < this.index.targets.length; i++) {
      var t = this.index.targets[i];
      if (policy.visibleRoles.indexOf(t.role) >= 0) visible.push(t);
    }
  }
  this.visibleTargets = visible;
  // 双手/全部角色可见时（最常见的 49 键双手模式），可见目标就是全部目标：
  // 复用同一 TargetIndex，避免对 50k 目标重复建树/排序。手部模式或角色筛选
  // 产生子集时仍单独建 visibleIndex。
  if (visible.length === this.index.targets.length && this.targetIndex
      && this.targetIndex.count === this.index.targets.length) {
    this.visibleIndex = this.targetIndex;
  } else {
    this.visibleIndex = new this._D.TargetIndex(visible);
  }
  this.hiddenUnsplit = (policy.hiddenRoles.indexOf('unsplit') >= 0)
    ? this._D.countTargetsByRole(this.index.targets, 'unsplit')
    : 0;
};

PracticeEngine.prototype._rebuildIndexes = function (versionChanged) {
  var arr = (this.index && this.index.targets) || [];
  for (var i = 0; i < arr.length; i++) {
    // 稳定目标顺序供同分 tie-break；放在非枚举属性，避免影响消息序列化。
    if (arr[i]._order === i && Object.prototype.hasOwnProperty.call(arr[i], '_order')) continue;
    try {
      Object.defineProperty(arr[i], '_order', {
        value: i, enumerable: false, configurable: true, writable: true,
      });
    } catch (e) {
      arr[i]._order = i;
    }
  }
  this.targetIndex = new this._D.TargetIndex(arr);
  this._refreshDerived();
  if (versionChanged) this._invalidateMatches();
};

PracticeEngine.prototype._invalidateMatches = function () {
  this.judge.reset();
  this._clearTransientFeedback();
};

PracticeEngine.prototype._clearTransientFeedback = function () {
  this.lastJudgment = { kind: 'none' };
  this._onsetByPitch = {};
  this.feedbackEpoch++;
};

PracticeEngine.prototype.setSettings = function (partial, source) {
  partial = partial || {};
  var before = this.settings;
  var beforePolicy = this._D.computePolicy(before);
  var merged = Object.assign({}, before, partial);
  this.settings = this._D.normalizeSettings(merged);
  if (this.index.counts && this.settings.keyboardSize !== before.keyboardSize) {
    this._D.updateRangeCounts(this.index.counts, this.settings);
  }
  this.policy = this._D.computePolicy(this.settings);
  var handChanged = this.policy.handMode !== beforePolicy.handMode;
  // 角色可见集合变化时使旧匹配失效；仅改阈值/反馈不重置已命中记录。
  var visibleChanged = this.policy.visibleRoles.join(',') !== beforePolicy.visibleRoles.join(',');
  if (source === 'restore') {
    var wantsAuto = this.settings.demoOn ||
      (this.settings.handMode !== 'both' && this.settings.accompanyOn);
    this.autoGate = wantsAuto ? 'waitStart' : 'open';
    this.sawStopped = false;
  } else {
    // 用户显式打开任一自动演奏开关，立即解除"等下次起播"闸门。
    var autoTurnedOn = (this.settings.demoOn && !before.demoOn) ||
      (this.settings.accompanyOn && !before.accompanyOn);
    if (autoTurnedOn) { this.autoGate = 'open'; this.sawStopped = false; }
    // 用户手动关掉所有自动演奏时不需要保持 waitStart 的武装状态。
    if (!this.settings.demoOn && !this.settings.accompanyOn && this.autoGate === 'waitStart') {
      this.autoGate = 'open';
    }
  }
  if (!this.settings.feedbackOn) {
    this._clearTransientFeedback();
  }
  if (handChanged || visibleChanged) {
    this._clearTransientFeedback();
    this.judge.reset();
  }
  if (handChanged || visibleChanged || !this.visibleIndex) this._refreshDerived();
  return this.policy;
};

PracticeEngine.prototype.getSettings = function () {
  return Object.assign({}, this.settings);
};

PracticeEngine.prototype.getPolicy = function () {
  return this.policy;
};

PracticeEngine.prototype.setArrangementSnapshot = function (snapshot) {
  this.snapshot = snapshot;
  this.index = this._D.buildArrangementTargets(snapshot, this.settings, this._targetCache);
  this._targetCache = this.index._cache || null;
  this._indexRebuildPending = false;
  this._roleTargets = null;
  this._roleTrackSig = '';
  this.scoreVersion++;
  this._rebuildIndexes(true);
  return this.index;
};

/*
 * max-core 发布 ScoreSync 的完整谱面版本。ScoreSync 不再重复构造目标索引；
 * 这里从 snapshot 唯一一次 buildArrangementTargets，再建立显示/判定窗口。
 * 只有新版本号才替换；半成品由 ScoreSync 拦截，不会到这里。
 */
PracticeEngine.prototype.applyPublishedTargets = function (publication) {
  if (!publication) return false;
  var newVersion = Number(publication.version) || 0;
  if (!(newVersion > this.scoreVersion)) return false;
  this.scoreVersion = newVersion;
  this.snapshot = publication.snapshot || this.snapshot;
  this.index = this._D.buildArrangementTargets(this.snapshot, this.settings, this._targetCache);
  this._targetCache = this.index._cache || null;
  this._roleTargets = null;
  this._roleTrackSig = '';
  // 调度器只需要 index.targets；判定/窗口查询所需的 TargetIndex 留到同一拍的
  // engine.tick 之后完成，避免把“必须先换新目标再调度”与全量索引重建叠在一起。
  this._indexRebuildPending = true;
  return true;
};

/*
 * 角色切换 incomplete 期间的选择性调度过滤：
 *  - 旧快照中撤销/替换的轨道立即从自动调度中屏蔽并释放其活动音；
 *  - 未变轨道的目标、长音与后续起音完整保留；
 *  - 完整新快照发布后由 applyPublishedTargets/setArrangementSnapshot 自动解除。
 */
PracticeEngine.prototype.setRoleChangeTrackFilter = function (blockedTrackKeys) {
  var keys = Array.isArray(blockedTrackKeys) ? blockedTrackKeys : [];
  var norm = [];
  for (var i = 0; i < keys.length; i++) norm.push(String(keys[i]));
  norm.sort();
  var sig = norm.join('\u0000');
  if (sig === this._roleTrackSig) return [];
  this._roleTrackSig = sig;
  if (norm.length === 0) {
    this._roleTargets = null;
    return [];
  }
  var blocked = new Map();
  for (var j = 0; j < norm.length; j++) blocked.set(norm[j], true);
  var source = (this.index && this.index.targets) || [];
  var filtered = [];
  for (var k = 0; k < source.length; k++) {
    if (!blocked.has(String(source[k].trackKey))) filtered.push(source[k]);
  }
  // 旧索引里没有这些轨道的目标（例如纯新增角色）时仍使用原数组，
  // 避免无谓地让调度器按新数组重建排序/索引。
  this._roleTargets = filtered.length === source.length ? null : filtered;
  var res = this.scheduler.releaseTracksNow(blocked, 'role_change');
  for (var ri = 0; ri < res.events.length; ri++) {
    if (res.events[ri].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.finishPublishedIndexes = function () {
  if (!this._indexRebuildPending) return false;
  this._indexRebuildPending = false;
  this._rebuildIndexes(true);
  return true;
};

PracticeEngine.prototype.setPublishedIndex = function (publication) {
  if (!publication) return false;
  var newVersion = Number(publication.version) || 0;
  if (!this.applyPublishedTargets(publication)) {
    if (this._indexRebuildPending && newVersion === this.scoreVersion) {
      return this.finishPublishedIndexes();
    }
    return false;
  }
  this.finishPublishedIndexes();
  return true;
};

PracticeEngine.prototype._elapsedBeats = function (atMs) {
  var tr = this.transport;
  if (!tr.playing) return 0;
  var dt = Number(atMs) - Number(tr.wallMs);
  if (!isFinite(dt) || dt <= 0) return 0;
  if (dt > 1000) dt = 1000; // 没有宿主新样本时不让外推无限增长
  return dt * tr.bpm / 60000;
};

PracticeEngine.prototype._estimateBeat = function (atMs) {
  var tr = this.transport;
  var beat = tr.beat + this._elapsedBeats(atMs);
  if (tr.playing && tr.loop && tr.loopEnd - tr.loopStart > PE_EPS && atMs > tr.wallMs) {
    if (tr.beat >= tr.loopStart - PE_EPS && tr.beat < tr.loopEnd - PE_EPS) {
      var len = tr.loopEnd - tr.loopStart;
      if (beat >= tr.loopEnd) beat = tr.loopStart + ((beat - tr.loopStart) % len);
    }
  }
  return beat;
};

PracticeEngine.prototype._autoAllowed = function () {
  if (this.autoSuspended) return [];
  if (this.autoGate === 'waitStart') return [];
  return this.policy.autoRoles;
};

PracticeEngine.prototype.tick = function (transport) {
  var tr = transport || {};
  var beat = Number(tr.beat);
  if (!isFinite(beat)) beat = this.transport.beat;
  var bpm = Number(tr.bpm);
  if (!(bpm > 0)) bpm = this.transport.bpm || 120;
  var wallMs = Number(tr.wallMs);
  if (!isFinite(wallMs)) wallMs = this.transport.wallMs;
  var playing = !!tr.playing;
  this.transport = {
    beat: beat, bpm: bpm, playing: playing, wallMs: wallMs,
    loop: !!tr.loop,
    loopStart: Number(tr.loopStart) || 0,
    loopEnd: Number(tr.loopEnd) || 0,
    valid: tr.valid !== false,
  };
  var now = wallMs;
  var gapMs = this._lastTickWallMs === undefined || this._lastTickWallMs === null ? 0 : now - this._lastTickWallMs;
  this._lastTickWallMs = now;

  // 保存的自动演奏偏好：只有先看到停播（或用户显式打开）后的下一次起播才放行。
  if (!playing) {
    this.sawStopped = true;
  } else if (this.autoGate === 'waitStart' && this.sawStopped) {
    this.autoGate = 'open';
  }

  var roles = this._autoAllowed();
  var loopKeyBefore = this.transport.loop ? (this.transport.loopStart + ':' + this.transport.loopEnd) : 'off';
  var loopKeyChanged = this._loopKey !== undefined && this._loopKey !== loopKeyBefore;
  this._loopKey = loopKeyBefore;
  if (loopKeyChanged) { this.judge.reset(); this._clearTransientFeedback(); this.loopCycle = 0; }

  var res = this.scheduler.update(this.transport, this._roleTargets || this.index.targets, roles);
  if (res.discontinuity) {
    this.stats.resyncs++;
    this._clearTransientFeedback();
    if (res.jumpKind === 'wrap') {
      // 真实折返进入下一轮；提前命中下一轮时使用的绝对轮次键保持不变。
      this.loopCycle++;
      this.judge.dropCyclesBefore(this.loopCycle);
    } else if (res.jumpKind === 'locate' || res.jumpKind === 'gap' || res.jumpKind === 'start' || res.jumpKind === 'resume') {
      this.judge.reset();
      this.loopCycle = 0;
    }
  } else if (!playing && this._wasPlaying) {
    this._clearTransientFeedback();
  }
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'on') this.stats.demoOn++;
    else this.stats.demoOff++;
  }
  this._wasPlaying = playing;
  return res.bytes;
};

/*
 * 起音候选取自 visibleIndex + 循环轮次；不扫描全曲。返回实际出现副本，
 * occurrenceKey 区分轮次；cross-boundary 早击/晚击都按连续时间比较。
 */
PracticeEngine.prototype._candidatesForJudgment = function (pitch, liveBeat) {
  var tr = this.transport;
  var out = [];
  if (!this.visibleIndex) return out;
  var bpm = tr.bpm > 0 ? tr.bpm : 120;
  var hitMs = this.settings.hitMs;
  var earlyLateMs = Math.max(hitMs, this.settings.earlyLateMs);
  var calibration = this.settings.calibrationMs;
  var maxEarlyMs = Math.max(400, earlyLateMs) + Math.max(0, calibration);
  var maxLateMs = earlyLateMs + Math.max(0, -calibration);
  var backBeats = maxEarlyMs * bpm / 60000 + 1e-6;
  var forwardBeats = maxLateMs * bpm / 60000 + 1e-6;
  var loopOn = !!tr.loop && tr.loopEnd - tr.loopStart > PE_EPS;
  var loopStart = tr.loopStart, loopEnd = tr.loopEnd, len = loopEnd - loopStart;

  function addCandidate(base, onset, end, key, round) {
    var copy = Object.create(base);
    copy.id = base.id;
    copy.occurrenceKey = key;
    copy.roundIndex = round;
    copy.onsetBeat = onset;
    copy.endBeat = end;
    copy.baseOnsetBeat = base.onsetBeat;
    copy.baseEndBeat = base.endBeat;
    copy.pitch = base.pitch;
    copy.role = base.role;
    copy.velocity = base.velocity;
    try {
      Object.defineProperty(copy, '_order', { value: base._order, enumerable: false, configurable: true, writable: true });
    } catch (e) { copy._order = base._order; }
    out.push(copy);
  }

  if (!loopOn) {
    var baseList = this.visibleIndex.queryPitchRange(pitch, liveBeat - backBeats, liveBeat + forwardBeats) || [];
    for (var i = 0; i < baseList.length; i++) {
      var t = baseList[i];
      addCandidate(t, t.onsetBeat, t.endBeat, t.id, 0);
    }
    return out;
  }

  if (liveBeat < loopEnd - PE_EPS) {
    if (liveBeat < loopStart - PE_EPS) {
      var before = this.visibleIndex.queryPitchRange(pitch, liveBeat - backBeats, Math.min(liveBeat + forwardBeats, loopEnd)) || [];
      for (var b = 0; b < before.length; b++) {
        var tb = before[b];
        if (tb.onsetBeat >= loopEnd - PE_EPS) continue;
        if (tb.onsetBeat < loopStart - PE_EPS) {
          addCandidate(tb, tb.onsetBeat, tb.endBeat, tb.id + '@' + this.loopCycle, 0);
        } else {
          addCandidate(tb, tb.onsetBeat, Math.min(tb.endBeat, loopEnd), tb.id + '@' + this.loopCycle, 0);
        }
      }
      return out;
    }
    // 在循环内：按连续演奏时间展开附近轮次，区间由判定窗口反推。
    var rMin = Math.floor((liveBeat - backBeats - loopEnd) / len) - 1;
    var rMax = Math.ceil((liveBeat + forwardBeats - loopStart) / len) + 1;
    if (rMax - rMin > 31) { rMax = rMin + 31; }
    for (var r = rMin; r <= rMax; r++) {
      var lo = Math.max(loopStart, liveBeat - backBeats - r * len);
      var hi = Math.min(loopEnd, liveBeat + forwardBeats - r * len);
      if (hi < lo - PE_EPS) continue;
      var arr = this.visibleIndex.queryPitchRange(pitch, lo, hi) || [];
      for (var j = 0; j < arr.length; j++) {
        var t2 = arr[j];
        if (t2.onsetBeat < loopStart - PE_EPS || t2.onsetBeat >= loopEnd - PE_EPS) continue;
        var onset = t2.onsetBeat + r * len;
        var end = Math.min(t2.endBeat, loopEnd) + r * len;
        if (end <= onset + PE_EPS) continue;
        addCandidate(t2, onset, end, t2.id + '@' + (this.loopCycle + r), r);
      }
    }
  }
  return out;
};

PracticeEngine.prototype._onsetEvent = function (pitch, kind, accent, atMs, result) {
  if (kind === 'none') {
    delete this._onsetByPitch[pitch];
    return;
  }
  this._onsetSeq++;
  this._onsetByPitch[pitch] = {
    seq: this._onsetSeq,
    pitch: pitch,
    kind: kind,
    accent: accent ? 1 : 0,
    t: atMs,
    targetId: result && result.targetId !== undefined ? result.targetId : null,
    occurrenceKey: result && result.occurrenceKey !== undefined ? result.occurrenceKey : null,
  };
};

PracticeEngine.prototype._evaluateLiveAttack = function (ev, atMs) {
  if (!this.settings.feedbackOn || !this.transport.playing || this.autoSuspended || !this.transport.valid) {
    return;
  }
  var now = Number(atMs);
  if (!isFinite(now)) now = this.transport.wallMs;
  var liveBeat = this._estimateBeat(now);
  var candidates = this._candidatesForJudgment(ev.note, liveBeat);
  // 过晚补按不限在起音附近：另按当前拍位查整个仍在发声的同音小节。
  // 这里复用与持续重合相同的窗口，让 500ms/1s 后的长音补按仍能给向下折角。
  var overlaps = this._soundingTargetsAt(liveBeat, ev.note);
  var result = this.judge.evaluate({
    pitch: ev.note,
    liveBeat: liveBeat,
    bpm: this.transport.bpm,
    hitMs: this.settings.hitMs,
    earlyLateMs: this.settings.earlyLateMs,
    calibrationMs: this.settings.calibrationMs,
    targets: candidates,
    lateOverlapTargets: overlaps,
    playing: true,
  });
  this.lastJudgment = result;
  if (result.kind === 'hit') this.stats.hits++;
  else if (result.kind === 'early') { this.stats.early++; if (!result.accent) this.stats.softEarly++; }
  else if (result.kind === 'late') { this.stats.late++; if (!result.accent) this.stats.softLate++; }
  var eventKind = result.kind === 'none' ? 'none' : result.kind;
  this._onsetEvent(ev.note, eventKind, !!result.accent, now, result);
  // 所有 MIDI 音高各保留一次最新事件，显示音域由浮窗决定。
  if (Object.keys(this._onsetByPitch).length > 128) this._pruneOnsets(now);
};

/*
 * 当前拍位下仍与判定线相交的可见目标出现（当前轮；循环内裁到右边界）。
 * 与窗口/判定相同的绝对轮次键；用于 sustained 显示和过晚补按。
 */
PracticeEngine.prototype._soundingTargetsAt = function (beat, pitch) {
  var out = [];
  if (!this.visibleIndex) return out;
  var tr = this.transport;
  var loopOn = !!tr.loop && tr.loopEnd - tr.loopStart > PE_EPS;
  var inLoop = loopOn && beat >= tr.loopStart - PE_EPS && beat < tr.loopEnd - PE_EPS;
  var baseList = this.visibleIndex.queryOverlaps(beat, beat + PE_EPS) || [];
  for (var i = 0; i < baseList.length; i++) {
    var t = baseList[i];
    if (pitch !== undefined && t.pitch !== pitch) continue;
    if (loopOn) {
      if (inLoop) {
        if (t.onsetBeat < tr.loopStart - PE_EPS || t.onsetBeat >= tr.loopEnd - PE_EPS) continue;
      } else if (t.onsetBeat >= tr.loopEnd - PE_EPS) {
        continue;
      }
    }
    var end = inLoop ? Math.min(t.endBeat, tr.loopEnd) : t.endBeat;
    if (beat < t.onsetBeat - PE_EPS || beat >= end - PE_EPS) continue;
    var copy = Object.create(t);
    copy.id = t.id;
    copy.onsetBeat = t.onsetBeat;
    copy.endBeat = end;
    copy.baseOnsetBeat = t.onsetBeat;
    copy.baseEndBeat = end;
    copy.roundIndex = 0;
    copy.occurrenceKey = loopOn ? (t.id + '@' + this.loopCycle) : t.id;
    out.push(copy);
  }
  return out;
};

PracticeEngine.prototype._pruneOnsets = function (now) {
  var keys = Object.keys(this._onsetByPitch);
  for (var i = 0; i < keys.length; i++) {
    var e = this._onsetByPitch[keys[i]];
    if (!e || now - e.t >= PE_FEEDBACK_TOTAL_MS) {
      delete this._onsetByPitch[keys[i]];
      this.stats.droppedFeedback++;
    }
  }
};

// Max 传入即时输出回调，先交付经过仲裁的 MIDI，再处理可选的演奏反馈。
// 纯模块调用者未传回调时仍按原约定返回字节数组。
PracticeEngine.prototype.handleLiveByte = function (byte, atMs, send) {
  var out = [];
  var events = this.parser.feed(byte);
  for (var i = 0; i < events.length; i++) {
    var ev = events[i];
    var bytes;
    var attack = this._D.isNoteAttack(ev);
    if (attack) {
      this.stats.liveNoteOn++;
      this.receivedLive = true;
      bytes = this.arbiter.liveNoteOn(ev.channel, ev.note, ev.velocity, ev.bytes);
    } else if (this._D.isNoteRelease(ev)) {
      this.stats.liveNoteOff++;
      bytes = this.arbiter.liveNoteRelease(ev.channel, ev.note, ev.bytes);
    } else if (ev.type === 'cc') {
      this.stats.cc++;
      bytes = ev.bytes;
    } else {
      this.stats.other++;
      bytes = ev.bytes;
    }
    if (!bytes) continue;
    if (send) send(bytes);
    else for (var j = 0; j < bytes.length; j++) out.push(bytes[j]);
    if (attack) {
      try {
        this._evaluateLiveAttack(ev, atMs);
      } catch (e) {
        delete this._onsetByPitch[ev.note];
        this.stats.feedbackErrors = (this.stats.feedbackErrors || 0) + 1;
        this.lastFeedbackError = String((e && e.message) || e);
      }
    }
  }
  return out;
};

PracticeEngine.prototype.handleLiveBytes = function (bytes, atMs) {
  var out = [];
  for (var i = 0; i < bytes.length; i++) {
    var part = this.handleLiveByte(bytes[i], atMs);
    for (var j = 0; j < part.length; j++) out.push(part[j]);
  }
  return out;
};

/* Transport 失联：释放自动音，丢弃位置连续性，现场键不动。 */
PracticeEngine.prototype.transportLost = function (reason) {
  var res = this.scheduler.transportLost(reason || 'transport_lost');
  this.transport.valid = false;
  this.transport.playing = false;
  this.judge.reset();
  this._clearTransientFeedback();
  this._wasPlaying = false;
  this.loopCycle = 0;
  this._lastTickWallMs = null;
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.suspendAutomation = function (reason) {
  if (this.autoSuspended) return [];
  this.autoSuspended = true;
  this.suspendReason = reason || 'suspended';
  this.stats.suspended++;
  var res = this.scheduler.releaseAllNow(this.suspendReason);
  this.judge.reset();
  this._clearTransientFeedback();
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.resumeAutomation = function () {
  if (!this.autoSuspended) return;
  this.autoSuspended = false;
  this.suspendReason = '';
  this.judge.reset();
};

/* 设备停用/失去资格后，即使设置里示范仍为开，也要等重新启用后的下一次起播。 */
PracticeEngine.prototype.deferAutoUntilNextStart = function () {
  var wants = this.settings.demoOn ||
    (this.settings.handMode !== 'both' && this.settings.accompanyOn);
  this.autoGate = wants ? 'waitStart' : 'open';
  this.sawStopped = false;
};

/* 设备停用/移除/运行资格丢失：只释放本机生成的自动音，不改变现场键事实。 */
PracticeEngine.prototype.releaseAutomation = function (reason) {
  var res = this.scheduler.releaseAllNow(reason || 'runtime_release');
  this.judge.reset();
  this._clearTransientFeedback();
  for (var i = 0; i < res.events.length; i++) {
    if (res.events[i].type === 'off') this.stats.demoOff++;
  }
  return res.bytes;
};

PracticeEngine.prototype.panic = function () {
  this.setSettings({ demoOn: false, accompanyOn: false });
  this.scheduler.clearActive();
  this.judge.reset();
  this._clearTransientFeedback();
  var offs = this.arbiter.panic();
  var out = [];
  for (var i = 0; i < offs.length; i++) {
    for (var j = 0; j < offs[i].length; j++) out.push(offs[i][j]);
  }
  return out;
};

PracticeEngine.prototype.getActiveDemoVoices = function () {
  return this.scheduler.getActiveVoices();
};

PracticeEngine.prototype.getLivePitches = function () {
  return this.arbiter.getLivePitches();
};

/*
 * 反馈所需的当前状态。起音事件带墙钟时间戳与目标身份；持续重合在核心用
 * 同一窗口索引计算，UI 只负责按时间播放动画。
 */
PracticeEngine.prototype.getFeedbackView = function (now) {
  if (!this.settings.feedbackOn) {
    return { onsets: [], sustains: [], feedbackEpoch: this.feedbackEpoch };
  }
  var at = Number(now);
  if (!isFinite(at)) at = this.transport.wallMs;
  this._pruneOnsets(at);
  var onsets = [];
  var keys = Object.keys(this._onsetByPitch);
  for (var i = 0; i < keys.length; i++) {
    var e = this._onsetByPitch[keys[i]];
    if (!e || e.kind === 'none') continue;
    if (at - e.t < PE_FEEDBACK_TOTAL_MS) onsets.push(e);
  }
  onsets.sort(function (a, b) { return a.pitch - b.pitch; });

  var sustains = [];
  var live = this.getLivePitches();
  if (live.length && this.visibleIndex) {
    var beat = this._estimateBeat(at);
    var sounding = this._soundingTargetsAt(beat);
    for (var li = 0; li < live.length; li++) {
      var pitch = live[li];
      for (var ai = 0; ai < sounding.length; ai++) {
        var t = sounding[ai];
        if (t.pitch !== pitch) continue;
        sustains.push({
          key: t.id,
          targetId: t.id,
          occurrenceKey: t.occurrenceKey,
          pitch: t.pitch,
          role: t.role,
          onsetBeat: t.onsetBeat,
          endBeat: t.endBeat,
          roundIndex: 0,
        });
      }
    }
  }
  return { onsets: onsets, sustains: sustains, feedbackEpoch: this.feedbackEpoch };
};

PracticeEngine.prototype.getStatus = function () {
  var issues = this.index.issues || [];
  for (var i = 0; i < issues.length; i++) {
    if (issues[i].type === 'playing_track_role') {
      return { code: 'playing_track_role', text: '这条轨不能作为谱面轨', action: 'settings' };
    }
  }
  var counts = this.index.counts;
  if (!this.snapshot || !counts || counts.tracksActive === 0) {
    return { code: 'no_tracks', text: '选择谱面轨', action: 'settings' };
  }
  if (counts.targets === 0) {
    return { code: 'no_targets', text: '谱面为空', action: 'settings' };
  }
  if (issues.length > 0) {
    return { code: 'track_issue', text: '确认谱面轨', action: 'settings' };
  }
  var hand = this.settings.handMode;
  var byRole = counts.byRole || {};
  if (hand === 'leftOnly') {
    if (!byRole.left) return { code: 'missing_left', text: '缺少左手谱', action: 'settings' };
  } else if (hand === 'rightOnly') {
    if (!byRole.right) return { code: 'missing_right', text: '缺少右手谱', action: 'settings' };
  }
  if (this.visibleTargets.length === 0) {
    if (hand === 'leftOnly') return { code: 'missing_left', text: '缺少左手谱', action: 'settings' };
    if (hand === 'rightOnly') return { code: 'missing_right', text: '缺少右手谱', action: 'settings' };
    return { code: 'no_visible_targets', text: '谱面为空', action: 'settings' };
  }
  if (this.hiddenUnsplit > 0) {
    return { code: 'hidden_unsplit', count: this.hiddenUnsplit, text: '', action: '' };
  }
  if (!this.receivedLive) return { code: 'no_input', text: '', action: '' };
  return { code: 'ok', text: '', action: '' };
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    PracticeEngine: PracticeEngine,
    PE_FEEDBACK_TOTAL_MS: PE_FEEDBACK_TOTAL_MS,
    PE_GAP_FLOOR_MS: PE_GAP_FLOOR_MS,
  };
}


/* ===== runtime-guard.js ===== */
'use strict';

/*
 * PRD2 §06 运行资格（纯逻辑，Max 共享存储由 max-core 注入）。
 *
 * 每个 Live Set 只允许一台 active 设备。设备从直通状态起步，只有在加载、启用或
 * 用户显式重试时执行必要检查；重复设备只显示一次提示，不租用计时器、不读谱、
 * 不调度、不绘制。占用带租约：active 设备低频续租，设备被移除且没有清理回调时，
 * 租约过期后重新加载/启用的设备可以重新取得资格；残留副本自己不自动接管。
 *
 * 共享存储只约定 read(key)/write(key, record)/remove(key)，由 Max Dict 等适配；
 * 本模块不依赖 Max，不假定全局变量名在真实 Live 中可用。真机未验证时由
 * max-core 把存储适配失败归为 unavailable（直通 + 提示重试）。
 */

var RG_LEASE_MS = 1500;
var RG_HEARTBEAT_MS = 250;

function RuntimeGuard(options) {
  options = options || {};
  this.store = options.store || null;
  this.ownerId = String(options.ownerId || ('owner-' + Math.random().toString(36).slice(2)));
  this.leaseMs = Number(options.leaseMs) > 0 ? Number(options.leaseMs) : RG_LEASE_MS;
  this.heartbeatMs = Number(options.heartbeatMs) > 0 ? Number(options.heartbeatMs) : RG_HEARTBEAT_MS;
  this.state = 'passive'; // passive | active | duplicate | unavailable
  this.setToken = '';
  this.lastHeartbeatAt = 0;
  this.lastError = '';
}

RuntimeGuard.prototype._key = function (setToken) {
  return 'set:' + String(setToken || this.setToken || '?');
};

RuntimeGuard.prototype._read = function (setToken) {
  if (!this.store) return null;
  try {
    var rec = this.store.read(this._key(setToken));
    if (!rec || typeof rec !== 'object') return null;
    if (typeof rec.owner !== 'string' || typeof rec.hb !== 'number' || !isFinite(rec.hb)) return null;
    return rec;
  } catch (e) {
    this.lastError = String((e && e.message) || e);
    return null;
  }
};

RuntimeGuard.prototype._write = function (setToken, rec) {
  if (!this.store) throw new Error('runtime store unavailable');
  this.store.write(this._key(setToken), rec);
};

RuntimeGuard.prototype._claim = function (setToken, now) {
  if (!this.store || !setToken) {
    this.state = 'unavailable';
    this.lastError = this.lastError || (!this.store ? 'runtime store unavailable' : 'set identity unavailable');
    return { state: this.state, error: this.lastError };
  }
  var rec;
  try {
    rec = this._read(setToken);
  } catch (eRead) {
    rec = null;
  }
  var fresh = rec && rec.owner !== this.ownerId && (now - rec.hb) >= 0 && (now - rec.hb) < this.leaseMs;
  if (fresh) {
    this.state = 'duplicate';
    this.setToken = setToken;
    return { state: 'duplicate', owner: rec.owner, message: '练琴已在其他设备运行' };
  }
  var next = { owner: this.ownerId, hb: now, leaseMs: this.leaseMs };
  try {
    this._write(setToken, next);
    var verify = this._read(setToken);
    if (!verify || typeof verify.owner !== 'string' || !verify.owner) {
      this.state = 'unavailable';
      this.lastError = 'runtime store readback empty';
      return { state: 'unavailable', error: this.lastError };
    }
    if (verify.owner !== this.ownerId) {
      this.state = 'duplicate';
      return { state: 'duplicate', message: '练琴已在其他设备运行' };
    }
  } catch (eWrite) {
    this.state = 'unavailable';
    this.lastError = String((eWrite && eWrite.message) || eWrite);
    return { state: 'unavailable', error: this.lastError };
  }
  this.setToken = setToken;
  this.state = 'active';
  this.lastHeartbeatAt = now;
  return { state: 'active' };
};

/*
 * 加载/启用/显式重试时调用一次。返回 {state, message?, error?}。
 * state: active | duplicate | unavailable
 */
RuntimeGuard.prototype.claim = function (setToken, now) {
  if (typeof now !== 'number' || !isFinite(now)) now = 0;
  this.lastError = '';
  return this._claim(setToken, now);
};

/*
 * active 设备的低频续租；不用于重复设备抢占。返回 {state, revoked}。
 * 若共享记录已被别的设备改写（例如原设备卡顿超过租约），立即撤销本设备的 active，
 * 由调用方释放自动音并停止时钟；本设备不会自动夺回。
 */
RuntimeGuard.prototype.renew = function (now) {
  if (this.state !== 'active') return { state: this.state, revoked: false };
  if (typeof now !== 'number' || !isFinite(now)) now = 0;
  if (now - this.lastHeartbeatAt < this.heartbeatMs) return { state: 'active', revoked: false };
  var rec;
  try {
    rec = this._read(this.setToken);
  } catch (eRead) {
    rec = null;
  }
  if (!rec || rec.owner !== this.ownerId) {
    this.state = rec && rec.owner ? 'duplicate' : 'unavailable';
    this.lastError = 'runtime lease lost';
    return { state: this.state, revoked: true, message: this.state === 'duplicate' ? '练琴已在其他设备运行' : '练琴暂不可用' };
  }
  try {
    this._write(this.setToken, { owner: this.ownerId, hb: now, leaseMs: this.leaseMs });
    this.lastHeartbeatAt = now;
  } catch (eWrite) {
    this.state = 'unavailable';
    this.lastError = String((eWrite && eWrite.message) || eWrite);
    return { state: 'unavailable', revoked: true, message: '练琴暂不可用' };
  }
  return { state: 'active', revoked: false };
};

/*
 * 设备停用、移除或 Set 关闭：只清除自己的占用。不碰其他设备的记录。
 */
RuntimeGuard.prototype.release = function () {
  var was = this.state;
  if (this.store && this.setToken) {
    try {
      var rec = this._read(this.setToken);
      if (rec && rec.owner === this.ownerId) this.store.remove(this._key(this.setToken));
    } catch (e) { /* lease expiry is the fallback */ }
  }
  if (this.state === 'active') this.state = 'passive';
  this.lastHeartbeatAt = 0;
  return { was: was, state: this.state };
};

RuntimeGuard.prototype.isActive = function () { return this.state === 'active'; };

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    RuntimeGuard: RuntimeGuard,
    RG_LEASE_MS: RG_LEASE_MS,
    RG_HEARTBEAT_MS: RG_HEARTBEAT_MS,
  };
}


/* ===== lom-snapshot.js ===== */
'use strict';

/*
 * LOM → Arrangement 快照的只读适配层（纯逻辑）。
 *
 * 通过一个最小网关接口读取 Live，不直接依赖 LiveAPI，便于 Node 用假网关单测：
 *   gateway.getCount(path, child)       → number        子对象数量（失败应抛错）
 *   gateway.getNumber(path, prop)       → number        数值/bool 属性
 *   gateway.getString(path, prop)       → string        字符串属性
 *   gateway.getNotes(clipPath)          → note[]        音符数组；调用/解析失败必须抛错
 *   gateway.getObjectId(path)           → string|number|null 当前对象 id（仅作本次会话内身份）
 *   gateway.getOwnTrackPath()           → string        设备所在弹奏轨的路径
 *
 * 错误处理（评审 CR-09）：
 *  - 区分成功（complete=true，允许合法空谱）、部分失败与整体失败
 *  - readErrors 记录出错的 path / scope / 轨道或片段标识，不把读取失败当成空谱
 *  - 只读，不调用任何 setter / 写入函数
 *
 * 性能（评审 PERF-01）：
 *  - 只有角色为 left / right / unsplit 的轨道才枚举 clips；
 *  - 片段为静音或非 MIDI 时不读取音符；不参与轨道/伴奏轨不产生 get_notes_extended 调用。
 */

function toFiniteNumber(v, fallback) {
  var n = Number(Array.isArray(v) ? v[0] : v);
  return isFinite(n) ? n : fallback;
}

function toBoolNumber(v) {
  if (Array.isArray(v)) v = v[0];
  if (v === true || v === 'true') return 1;
  if (v === false || v === 'false') return 0;
  var n = Number(v);
  return isFinite(n) ? (n ? 1 : 0) : 0;
}

function gatewayNum(gateway, path, prop, fallback) {
  try {
    return toFiniteNumber(gateway.getNumber(path, prop), fallback !== undefined ? fallback : 0);
  } catch (e) {
    return fallback !== undefined ? fallback : 0;
  }
}

function gatewayBool(gateway, path, prop, fallback) {
  try {
    return toBoolNumber(gateway.getNumber(path, prop));
  } catch (e) {
    return fallback ? 1 : 0;
  }
}

function gatewayStr(gateway, path, prop, fallback) {
  try {
    var v = gateway.getString(path, prop);
    if (Array.isArray(v)) v = v[0];
    if (v === undefined || v === null) return fallback || '';
    return String(v);
  } catch (e) {
    return fallback || '';
  }
}

/*
 * 会话内角色映射只认唯一对象 ID（track.key），绝不回退到名称或索引（评审 CR-06）。
 * roles 为 function 时由调用方显式解析（测试/特殊场景）；对象映射只在 roles[track.key] 查找。
 * 跨 Set 的身份恢复/缺失提示属于 M3，不在这里用名称或索引冒充 ID。
 */
function resolveRole(roles, info) {
  if (!roles) return 'none';
  if (typeof roles === 'function') {
    var r = roles(info);
    return (r === 'left' || r === 'right' || r === 'unsplit') ? r : 'none';
  }
  var key = info && info.key;
  if (key === undefined || key === null) return 'none';
  if (Object.prototype.hasOwnProperty.call(roles, key)) {
    var v = roles[key];
    if (v === 'left' || v === 'right' || v === 'unsplit') return v;
  }
  return 'none';
}

function readClipNotes(gateway, clipPath) {
  var notes = gateway.getNotes(clipPath); // 失败必须抛错，由调用方记录
  if (!Array.isArray(notes)) throw new Error('gateway.getNotes returned non-array');
  var out = [];
  for (var i = 0; i < notes.length; i++) {
    var n = notes[i];
    if (!n) continue;
    out.push({
      note_id: (n.note_id !== undefined && n.note_id !== null) ? n.note_id : ((n.id !== undefined) ? n.id : i),
      pitch: toFiniteNumber(n.pitch, NaN),
      start_time: toFiniteNumber(n.start_time !== undefined ? n.start_time : n.startTime, NaN),
      duration: toFiniteNumber(n.duration, NaN),
      velocity: toFiniteNumber(n.velocity, 100),
      mute: toBoolNumber(n.mute !== undefined ? n.mute : n.muted),
      probability: n.probability !== undefined ? toFiniteNumber(n.probability, 1) : 1,
      velocity_deviation: n.velocity_deviation !== undefined ? toFiniteNumber(n.velocity_deviation, 0) : 0,
      release_velocity: n.release_velocity !== undefined ? toFiniteNumber(n.release_velocity, 64) : 64,
    });
  }
  return out;
}

/*
 * 读取当前 Live Set 的只读谱面快照。
 * roles: 以会话对象 ID（track.key）为键的角色映射，或显式函数（测试用）。
 * 返回 { tracks, readErrors, complete, counts }
 */
function readArrangementSnapshot(gateway, roles) {
  var readErrors = [];
  var snapshot = {
    tracks: [], readErrors: readErrors, complete: false,
    counts: { tracks: 0, activeTracks: 0, skippedInactiveTracks: 0, clips: 0, notesReads: 0, notesSkippedMuted: 0, notesSkippedNonMidi: 0 },
  };
  var trackCount = 0;
  try {
    trackCount = toFiniteNumber(gateway.getCount('live_set', 'tracks'), 0);
  } catch (e) {
    readErrors.push({ path: 'live_set', scope: 'tracks', error: String((e && e.message) || e) });
    return snapshot;
  }
  snapshot.counts.tracks = trackCount;
  var ownPath = '';
  try { ownPath = String(gateway.getOwnTrackPath() || ''); } catch (e2) { ownPath = ''; }
  var ownId = null;
  if (ownPath) {
    try { ownId = gateway.getObjectId(ownPath); } catch (e2b) { ownId = null; }
  }

  for (var ti = 0; ti < trackCount; ti++) {
    var tpath = 'live_set tracks ' + ti;
    var trackId = null;
    try { trackId = gateway.getObjectId(tpath); } catch (e3) { trackId = null; }
    var info = {
      key: (trackId !== null && trackId !== undefined) ? String(trackId) : tpath,
      path: tpath,
      index: ti,
      name: gatewayStr(gateway, tpath, 'name', 'Track ' + (ti + 1)),
    };
    var role = resolveRole(roles, info);
    var isPlayingTrack = ownPath && (tpath === ownPath || (ownId !== null && ownId !== undefined && trackId !== null && trackId !== undefined && String(ownId) === String(trackId)));

    var track = {
      key: info.key,
      index: ti,
      name: info.name,
      role: role,
      isPlayingTrack: !!isPlayingTrack,
      clips: [],
    };

    var activeRole = (role === 'left' || role === 'right' || role === 'unsplit');
    if (!activeRole) {
      // 不参与/未配置的轨道：不枚举 clips、不读取音符（PERF-01）
      snapshot.counts.skippedInactiveTracks++;
      snapshot.tracks.push(track);
      continue;
    }
    snapshot.counts.activeTracks++;

    var clipCount = 0;
    try {
      clipCount = toFiniteNumber(gateway.getCount(tpath, 'arrangement_clips'), 0);
    } catch (e5) {
      readErrors.push({
        path: tpath, scope: 'arrangement_clips', trackIndex: ti, trackKey: track.key, trackName: track.name,
        error: String((e5 && e5.message) || e5),
      });
      clipCount = 0;
    }
    for (var ci = 0; ci < clipCount; ci++) {
      var cpath = tpath + ' arrangement_clips ' + ci;
      var clipId = null;
      try { clipId = gateway.getObjectId(cpath); } catch (e6) { clipId = null; }
      var isMidi = gatewayBool(gateway, cpath, 'is_midi_clip', 1);
      var muted = gatewayBool(gateway, cpath, 'muted', 0);
      var clip = {
        key: (clipId !== null && clipId !== undefined) ? String(clipId) : cpath,
        is_midi_clip: isMidi,
        muted: muted,
        start_time: gatewayNum(gateway, cpath, 'start_time', 0),
        end_time: gatewayNum(gateway, cpath, 'end_time', 0),
        start_marker: gatewayNum(gateway, cpath, 'start_marker', 0),
        end_marker: gatewayNum(gateway, cpath, 'end_marker', 0),
        looping: gatewayBool(gateway, cpath, 'looping', 0),
        loop_start: gatewayNum(gateway, cpath, 'loop_start', 0),
        loop_end: gatewayNum(gateway, cpath, 'loop_end', 0),
        notes: [],
      };
      snapshot.counts.clips++;
      if (!isMidi) {
        snapshot.counts.notesSkippedNonMidi++;
      } else if (muted) {
        snapshot.counts.notesSkippedMuted++;
      } else {
        try {
          snapshot.counts.notesReads++;
          clip.notes = readClipNotes(gateway, cpath);
        } catch (e7) {
          var emsg = String((e7 && e7.message) || e7);
          clip.notesError = emsg;
          readErrors.push({
            path: cpath, scope: 'notes', trackIndex: ti, trackKey: track.key, trackName: track.name,
            clipIndex: ci, clipKey: clip.key, error: emsg,
          });
        }
      }
      track.clips.push(clip);
    }
    snapshot.tracks.push(track);
  }
  snapshot.complete = readErrors.length === 0;
  return snapshot;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    readArrangementSnapshot: readArrangementSnapshot,
    readClipNotes: readClipNotes,
    resolveRole: resolveRole,
    toBoolNumber: toBoolNumber,
  };
}


/* ===== lom-gateway.js ===== */
'use strict';

/*
 * LiveAPI 网关实现：把 v8 的 LiveAPI 只读调用包装成 lom-snapshot.js 需要的接口。
 * 不包含任何 set / call 写操作；只调用 get / getstring / getcount 和只读的
 * Clip.get_notes_extended。
 *
 * 评审 CR-09：get_notes_extended 调用或解析失败必须抛出，由快照层记录出错片段；
 * 合法空结果（如 {"notes":[]}）才返回空数组。不得把失败伪装成“空谱面”。
 *
 * 每次读取快照使用一个临时 API 缓存（beginRead/endRead），避免路径变化导致缓存陈旧，
 * 同时在一次读取内复用同一路径的 LiveAPI 对象。
 */

function strictLomNumber(v, what) {
  if (Array.isArray(v)) {
    if (!v.length) throw new Error(what + ': empty LiveAPI result');
    v = v[0];
  }
  if (v === undefined || v === null || v === '') {
    throw new Error(what + ': missing LiveAPI value');
  }
  var n = Number(v);
  if (!isFinite(n)) throw new Error(what + ': non-numeric LiveAPI value ' + String(v));
  return n;
}

function strictLomString(v, what) {
  if (Array.isArray(v)) {
    if (!v.length) throw new Error(what + ': empty LiveAPI result');
    v = v[0];
  }
  if (v === undefined || v === null) {
    throw new Error(what + ': missing LiveAPI string');
  }
  return String(v);
}

/*
 * 严格解析 get_notes_extended 返回值：
 *  - JSON 字符串 / 已经是对象 / 已经是 notes 数组 / Max Dict 风格 get('notes')
 *  - null/undefined、非法 JSON、缺少 notes 的普通对象 → 抛出 Error
 */
function parseNotesResult(res) {
  if (res === null || res === undefined) throw new Error('empty get_notes_extended result');
  if (typeof res === 'string') {
    var parsed;
    try {
      parsed = JSON.parse(res);
    } catch (e) {
      throw new Error('invalid get_notes_extended JSON');
    }
    return parseNotesResult(parsed);
  }
  if (Array.isArray(res)) return res.slice();
  if (typeof res === 'object') {
    if (Array.isArray(res.notes)) return res.notes.slice();
    if (typeof res.get === 'function') {
      var n = res.get('notes');
      if (n === undefined || n === null || n === res) throw new Error('notes missing in dict result');
      return parseNotesResult(n);
    }
    var keys = Object.keys(res);
    if (keys.length === 0) throw new Error('notes missing in empty object');
    if (/^\d+$/.test(keys[0])) {
      var out = [];
      for (var i = 0; i < keys.length; i++) {
        if (res[String(i)] !== undefined) out.push(res[String(i)]);
      }
      return out;
    }
  }
  throw new Error('invalid get_notes_extended result');
}

// 兼容旧导出名：现在是严格解析，非法输入会抛错
function extractNotesFromValue(res) {
  return parseNotesResult(res);
}

function MaxLomGateway(LiveAPICtor) {
  this.LiveAPI = LiveAPICtor;
  this._readCache = null;
  this.lastError = '';
  this.notesCalls = 0;
  this.hostNoteMaxMs = 0;
  this.noteWatches = new Map();
  this.observeLoop = false;
  this.notesChanged = false;
  this.watchFailed = false;
}

MaxLomGateway.prototype._api = function (path) {
  if (!this._readCache) this._readCache = new Map();
  var api = this._readCache.get(path);
  if (!api) {
    api = new this.LiveAPI(path);
    this._readCache.set(path, api);
  }
  return api;
};

MaxLomGateway.prototype.beginRead = function (observeLoop) {
  this._readCache = new Map();
  this.observeLoop = !!observeLoop;
  this.notesChanged = false;
  this.noteWatches.forEach(function (w) { w.used = false; });
};

MaxLomGateway.prototype._unwatch = function (path, w) {
  w.live = false;
  this.noteWatches.delete(path);
  try { w.api.property = ''; } catch (e) { /* 对象可能已经移除 */ }
};

MaxLomGateway.prototype.endRead = function () {
  var self = this;
  this.noteWatches.forEach(function (w, path) {
    if (!w.used) self._unwatch(path, w);
  });
  this._readCache = null;
};

MaxLomGateway.prototype.clearWatches = function () {
  var self = this;
  this.noteWatches.forEach(function (w, path) { self._unwatch(path, w); });
  this.notesChanged = false;
  this.observeLoop = false;
};

// 仅播放循环内的活动 MIDI 片段使用 notes 通知。回调只标记变化，
// 不在通知中访问 LOM 或发布目标。无有效 ID 或不支持订阅时保留原轮询。
MaxLomGateway.prototype.noteWatch = function (path, key) {
  if (!this.observeLoop || this.watchFailed || !this._readCache) return null;
  var w = this.noteWatches.get(path);
  try {
    var current = this._readCache.get(path);
    if (!current || !('property' in current) || !Number(current.id) || String(current.id) !== key) return null;
    if (w && (w.key !== key || String(w.api.id) !== key || w.api.property !== 'notes')) {
      this._unwatch(path, w);
      w = null;
    }
    if (!w) {
      if (this.noteWatches.size >= 16) return null;
      var self = this;
      w = { key: key, live: true, dirty: true };
      w.api = new this.LiveAPI(function () {
        if (w.live) { w.dirty = true; self.notesChanged = true; }
      }, path);
      w.api.property = 'notes';
      if (String(w.api.id) !== key || w.api.property !== 'notes') throw new Error('notes unavailable');
      this.noteWatches.set(path, w);
    }
    w.used = true;
    return w;
  } catch (e) {
    if (w) this._unwatch(path, w);
    this.watchFailed = true;
    this.clearWatches();
    return null;
  }
};

MaxLomGateway.prototype.getCount = function (path, child) {
  var api = this._api(path);
  return strictLomNumber(api.getcount(child), 'getcount ' + path + '/' + child);
};

MaxLomGateway.prototype.getNumber = function (path, prop) {
  var api = this._api(path);
  return strictLomNumber(api.get(prop), 'get ' + path + '.' + prop);
};

MaxLomGateway.prototype.getString = function (path, prop) {
  var api = this._api(path);
  var v;
  try {
    if (typeof api.getstring === 'function') v = api.getstring(prop);
    else v = api.get(prop);
  } catch (e) {
    throw new Error('getstring ' + path + '.' + prop + ': ' + String((e && e.message) || e));
  }
  return strictLomString(v, 'getstring ' + path + '.' + prop);
};

MaxLomGateway.prototype.getObjectId = function (path) {
  var api = this._api(path);
  var id = api.id;
  if (id === undefined || id === null || id === 0 || id === '0') return null;
  return id;
};

MaxLomGateway.prototype.getOwnTrackPath = function () {
  var api = new this.LiveAPI('this_device canonical_parent');
  var p = '';
  if (api.unquotedpath) p = String(api.unquotedpath);
  else if (api.path) p = String(api.path);
  if (p.length >= 2 && p.charAt(0) === '"' && p.charAt(p.length - 1) === '"') {
    p = p.slice(1, -1);
  }
  return p;
};

MaxLomGateway.prototype.getNotes = function (clipPath, memo) {
  var api = this._api(clipPath);
  this.notesCalls++;
  var watch = this.noteWatches.get(clipPath);
  // 先清标记，读取过程中收到的新通知留给下一拍。失败重试仍走强制读取。
  if (watch) watch.dirty = false;
  var res;
  try {
    var start = Date.now();
    res = api.call('get_notes_extended', 0, 128, 0, 1000000);
    this.hostNoteMaxMs = Math.max(this.hostNoteMaxMs, Date.now() - start);
  } catch (e) {
    this.lastError = 'get_notes_extended failed: ' + String((e && e.message) || e);
    throw new Error(this.lastError);
  }
  try {
    // 仍然每次询问 Live。只对完全一致的不可变字符串复用上次成功的规范化结果。
    if (memo && typeof res === 'string') {
      memo.text = res;
      if (res === memo.previous && memo.notes) {
        this.lastError = '';
        memo.hit = true;
        return memo.notes;
      }
    }
    var notes = parseNotesResult(res);
    this.lastError = '';
    return notes;
  } catch (e2) {
    this.lastError = 'parse notes failed: ' + String((e2 && e2.message) || e2);
    throw new Error(this.lastError);
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MaxLomGateway: MaxLomGateway,
    extractNotesFromValue: extractNotesFromValue,
    parseNotesResult: parseNotesResult,
  };
}


/* ===== max-core.js ===== */
/* global outlet, post, LiveAPI, Dict, MaxString, Date, Math, JSON, String, Number, Array, Object, Set, Map, isFinite */

/*
 * YL 练琴 v8 核心胶水（PRD2 / v0.2）。
 *
 * 分工：
 *  - PracticeEngine + 纯模块负责 MIDI/示范/判定/反馈；
 *  - 本文件只做 Max 消息、LiveAPI、运行资格、有界 UI 传输和持久化适配；
 *  - 运行资格通过前只初始化引擎与直通，不启用 metro，不创建 gateway/scoreSync；
 *  - 会话内角色绑定与跨 Set 身份在 SS(settings-state) 中分离，pattr Blob 状态随 Set 保存。
 */

var engine = new PracticeEngine();
var liveSetApi = null;
var gateway = null;
var scoreSync = null;
var sharedStore = null;
var runtimeGuard = null;
var ownerId = 'yl-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
var runtimeEnabled = true;
var runtimeState = 'passive'; // passive | active | duplicate | unavailable
var runtimeMessage = '';
var initialized = false;
var initAttempted = false;
var lastError = '';
var ownTrackName = '';
var transportReads = 0;

// 5ms 心跳粒度下，13ms 目标使实际发送落在 ~15ms 档，≥60fps 渲染触发。
var UI_FRAME_MS = 13;
var UI_LEASE_MS = 280;
var UI_HELLO_LEASE_MS = 1000;
var UI_STALL_RESEND_MS = 450;
// 浮窗按实测绘制耗时/帧间隔分级降级（PRD2 §07.2）：先减少装饰，再由核心降低送帧频率。
// 0=正常；1=装饰降级、20ms 一帧（约 50fps）；2=深度降级、33ms 一帧（约 30fps）。
var UI_FRAME_MS_DEGRADED_1 = 20;
var UI_FRAME_MS_DEGRADED_2 = 33;
var uiDegradeLevel = 0;
var uiPerfPaintMs = 0;
var uiPerfIntervalMs = 0;
var uiPerfReports = 0;
var IDLE_POLL_MS = 20;
var PLAY_POLL_MS = 5;
var PLAY_STATE_POLL_MS = 20;
var TEMPO_POLL_MS = 50;
var LOOP_POLL_MS = 50;
var STOP_FULL_POLL_MS = 250;
var UI_MARGIN_BEATS = 2;
// 单次 ScoreSync 的读取时间预算：一次心跳中最多连续读取约 6ms 的音符，剩余的普通到期片段
// 留到下一轮（强制/编辑片段优先），避免两个超大片段在同一拍叠加成一次百毫秒级阻塞。
var SCORE_SYNC_BUDGET_MS = 6;
// 片段元数据去抖：播放/窗口打开时扫描较密，保留 300ms 避免连续拖动中间态；
// 停播关窗的普通轮询间隔本身已达 1.6–1.9s，首次看到的变化已足够稳定，立即提交才能保持 2s 上限。
var SCORE_META_DEBOUNCE_MS = 300;
// 普通轮询目标间隔：单片段保持 1900 ms（E1 停播 10s 核对 5 次不增加空闲负载）；
// 有多个参与片段时提前到 1600 ms，为读取预算外的分批补读（含 P0-03 的 26ms
// 读取量级）、播放中主同步最多 180 ms 的检查相位与版本发布预留时间。
var SCORE_NORMAL_POLL_MS_SINGLE = 1900;
var SCORE_NORMAL_POLL_MS_MULTI = 1600;
// 播放中给单片段普通轮询预留 50ms 读取/发布余量；停播仍回到 1900ms 保 E1。
var SCORE_PLAYING_NORMAL_POLL_MS = 1850;
// 停播普通轮询的到期余量：40ms 读取/发布缓冲，配合到期前 5ms 精确心跳，
// 单片段 1900ms + 40ms + 60ms 动态读取仍不超过 2s。
var SCORE_NORMAL_SYNC_MARGIN_MS = 35;
// 停播到期前最后一段改用 5ms 心跳，避免 20ms 定时粒度把 60ms 读取推过 2000ms。
var SCORE_DUE_FAST_WINDOW_MS = 30;
// 预算用尽但仍有普通到期片段：下一心跳立即继续，不要等一个完整轮询周期。
var SCORE_SYNC_POLL_FOLLOWUP_MS = 5;
// 已初始化后的编辑：若本轮同步已耗时较多，引擎索引重建放到下一拍，避免叠加成 >100ms 心跳。
var SCORE_PUBLICATION_DEFER_SYNC_MS = 25;

var transport = { beat: 0, bpm: 120, playing: false, loop: false, loopStart: 0, loopEnd: 0, wallMs: 0, valid: false };
var playKnown = false;
var lastPlayStatePollAt = 0;
var lastTempoPollAt = 0;
var lastLoopPollAt = 0;
var lastStopFullPollAt = 0;
var forceTransportRead = true;
var transportRetryAt = 0;
var transportBackoffMs = 0;
var TRANSPORT_RETRY_MIN_MS = 100;
var TRANSPORT_RETRY_MAX_MS = 1000;
var transportErrorText = '';

var timerOn = false;
var timerMs = 0;

// Max 的普通文本消息会生成长期存在的符号。播放帧只发送固定的缓冲区名称和序号。
// 同一时间最多一帧在途，重发、强制更新时由接收方校验序号。
var frameBuffer = null;
var bufferUnavailable = false;
var loopWindowIds = new Map();
var loopWindowSize = 0;
var selectedWindowId = 0;
var loopWindowHits = 0;
var uiSeq = 0;
var uiAckedSeq = 0;
var uiPendingSeq = 0;
var uiPendingSince = 0;
var uiLeaseUntil = 0;
var nextUiSendAt = 0;
var uiDirty = true;
var windowDirty = true;
var feedbackTailUntil = 0;
var windowId = 0;
var lastWindowSig = '';
var settingsSubscribed = false;
var diagOpen = false;
var nextDiagAt = 0;

var stateEncoded = '';
var persistedState = null;
var persistedApplied = false;
var stateSeen = false;
var stateGraceUntil = 0;
var STATE_RESTORE_GRACE_MS = 1000;
var userTouched = false;
var roleBook = null;
var roleView = { applied: {}, pending: [] };
var restorePhase = 'idle'; // idle | meta（列轨）| notes（候选指纹核对）| active（应用角色后的首次谱面）
var scoreFailureSince = 0;
var scoreErrorText = '';
var scoreInitialized = false;
var lastScoreBatchAt = 0;
var lastNormalPollAt = 0; // 最近一次普通档同步（或主动读取音符）；不因窗租约早期空扫而重置
var scoreStats = { batches: 0, notesReads: 0, maxMs: 0, metaMaxMs: 0, lastMs: 0, published: 0 };
var scoreNextBatchAt = 0; // 尚有强制批次/读取错误时提前下一轮；普通轮询仍按主节奏
var scoreNextDueAt = 0; // ScoreSync 回报的最早普通轮询到期时刻（绝对时钟）
var scoreDrainFast = false; // 普通到期片段在预算外未读完：停播也临时用 5 ms 心跳
var scoreNormalPollMs = SCORE_NORMAL_POLL_MS_SINGLE; // 按当前参与片段数选择的普通轮询目标
var scoreFollowup = false; // 身份刚改变：下一 tick 立即按新角色发布一次
var roleSyncNotBefore = 0; // 角色命令后的首次整轨同步相位，避免命令回调内重读并保留余量
var roleRefreshPending = false; // 改谱后的指纹刷新延后到下一空闲心跳，避免与编辑发布叠加
var roleRefreshDeferred = 0;
var roleRefreshRuns = 0;
var roleRefreshMaxMs = 0;
var scoreSyncRanThisTick = false;
var pendingScoreResult = null;
var scorePublicationDeferred = 0;
var diagStats = { ticks: 0, tickSumMs: 0, tickMaxMs: 0, uiFrames: 0, lastUiAt: 0,
  lastPlayingTick: null, playingTicksOver25: 0, longestPlayingGap: 0 };

function nowMs() { return Date.now(); }

function safeNum(x) {
  if (Array.isArray(x)) x = x[0];
  var n = Number(x);
  return isFinite(n) ? n : null;
}

function round(n, digits) {
  var f = Math.pow(10, digits);
  return Math.round(n * f) / f;
}

function emitBytes(bytes) {
  if (!bytes) return;
  for (var i = 0; i < bytes.length; i++) outlet(0, bytes[i]);
}

function noteName(pitch) {
  var names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
  var n = Math.max(0, Math.min(127, Math.floor(pitch)));
  return names[n % 12] + (Math.floor(n / 12) - 1);
}

function pitchListText(list) {
  if (!list || !list.length) return '—';
  var parts = [];
  for (var i = 0; i < list.length; i++) parts.push(noteName(list[i]) + '(' + list[i] + ')');
  return parts.join(' ');
}

function readSetNumber(prop) {
  transportReads++;
  try {
    var v = liveSetApi.get(prop);
    if (v === undefined || v === null) return null;
    return safeNum(v);
  } catch (e) {
    lastError = String((e && e.message) || e);
    return null;
  }
}

// ---------------------------------------------------------------------------
// 运行资格 / 设备面板
// ---------------------------------------------------------------------------

function makeSharedStore() {
  if (typeof Dict === 'undefined') return null;
  try {
    var d = new Dict('yl_practice_runtime_v1');
    if (!d) return null;
    return {
      read: function (key) {
        var v = d.get(key);
        if (v === undefined || v === null || v === '') return null;
        if (typeof v === 'string') return JSON.parse(v);
        return JSON.parse(JSON.stringify(v));
      },
      write: function (key, rec) {
        d.set(key, JSON.stringify(rec));
      },
      remove: function (key) {
        d.set(key, JSON.stringify({ owner: '', hb: 0 }));
      },
    };
  } catch (e) {
    lastError = 'runtime store: ' + String((e && e.message) || e);
    return null;
  }
}

function deviceRouteText() {
  if (runtimeState === 'duplicate') return '练琴已在其他设备运行';
  if (runtimeState === 'unavailable') return '练琴暂不可用';
  return '';
}

// 关示范的设置消息可能先于最后一批自动 Note Off，须等释放后才能切回直通。
var midiPath = 1;
function syncMidiPath() {
  var automatic = initialized && runtimeState === 'active'
    && (engine.policy.autoRoles.length > 0 || engine.scheduler.active.size > 0);
  var next = automatic ? 2 : 1;
  if (midiPath === next) return;
  midiPath = next;
  outlet(4, 'ylMidiPath', next);
}

function emitDeviceState() {
  syncMidiPath();
  outlet(4, 'ylRoute', 'set', deviceRouteText());
  outlet(4, 'ylDemo', 'set', engine.settings.demoOn ? 1 : 0);
}

function setRuntimeState(state, message) {
  runtimeState = state;
  runtimeMessage = message || '';
  if (state === 'duplicate') runtimeMessage = '练琴已在其他设备运行';
  else if (state === 'unavailable') runtimeMessage = '练琴暂不可用';
  emitDeviceState();
}

function setTimer(ms) {
  if (!(ms > 0)) {
    if (timerOn) {
      outlet(2, 'stop');
      timerOn = false;
      timerMs = 0;
    }
    return;
  }
  if (!timerOn) {
    // Max metro 左入口以非零整数启动，可能同步返回首个 bang。
    // 先提交状态，避免首拍内 syncTimer 再次启动自身。
    timerOn = true;
    timerMs = ms;
    outlet(2, 'interval', ms);
    outlet(2, 1);
  } else if (timerMs !== ms) {
    outlet(2, 'interval', ms);
    timerMs = ms;
  }
}

function syncTimer() {
  if (runtimeState === 'active' && initialized) {
    var fast = (transport.valid && transport.playing) || scoreDrainFast || !!pendingScoreResult;
    if (!fast && scoreNextDueAt > 0) {
      var now = nowMs();
      // 停播无窗时只在到期前的小窗口内提高心跳精度；正常空闲仍为 20ms。
      if (now >= uiLeaseUntil && scoreNextDueAt + SCORE_NORMAL_SYNC_MARGIN_MS - now <= SCORE_DUE_FAST_WINDOW_MS) {
        fast = true;
      }
    }
    setTimer(fast ? PLAY_POLL_MS : IDLE_POLL_MS);
  } else {
    setTimer(0);
  }
}

function init() {
  initAttempted = true;
  if (!runtimeEnabled) return;
  if (runtimeState === 'active' && initialized) return;
  var now = nowMs();
  if (typeof LiveAPI === 'undefined') {
    setRuntimeState('unavailable', '练琴暂不可用');
    lastError = 'LiveAPI unavailable';
    syncTimer();
    return;
  }
  try {
    if (!liveSetApi) liveSetApi = new LiveAPI(function () {}, 'live_set');
    var probe = liveSetApi.get('tempo');
    if (probe === undefined || probe === null) throw new Error('live_set probe returned empty');
  } catch (e0) {
    setRuntimeState('unavailable', '练琴暂不可用');
    lastError = 'init: ' + String((e0 && e0.message) || e0);
    syncTimer();
    return;
  }
  var setToken = liveSetApi.id;
  if (!sharedStore) sharedStore = makeSharedStore();
  if (!runtimeGuard) runtimeGuard = new RuntimeGuard({ store: sharedStore, ownerId: ownerId });
  var claim = runtimeGuard.claim(setToken === undefined || setToken === null ? '' : String(setToken), now);
  if (claim.state !== 'active') {
    setRuntimeState(claim.state === 'duplicate' ? 'duplicate' : 'unavailable', '');
    lastError = claim.error || '';
    syncTimer();
    return;
  }
  runtimeState = 'active';
  runtimeMessage = '';
  if (!gateway) gateway = new MaxLomGateway(LiveAPI);
  if (!roleBook) roleBook = SS.createRoleIdentity(SS.createState(engine.getSettings()));
  initialized = true;
  transport.valid = false;
  playKnown = false;
  forceTransportRead = true;
  transportErrorText = '';
  transportRetryAt = 0;
  transportBackoffMs = 0;
  scoreFailureSince = 0;
  scoreErrorText = '';
  scoreInitialized = false;
  lastScoreBatchAt = 0;
  lastNormalPollAt = 0;
  scoreNextBatchAt = 0;
  scoreNextDueAt = 0;
  scoreDrainFast = false;
  scoreNormalPollMs = SCORE_NORMAL_POLL_MS_SINGLE;
  scoreFollowup = false;
  roleSyncNotBefore = 0;
  roleRefreshPending = false;
  lastWindowSig = '';
  windowDirty = true;
  uiDirty = true;
  uiDegradeLevel = 0;
  uiPerfPaintMs = 0;
  uiPerfIntervalMs = 0;
  uiPendingSeq = 0;
  uiAckedSeq = 0;
  stateGraceUntil = now + STATE_RESTORE_GRACE_MS;
  if (persistedState && !persistedApplied && !userTouched) applyPersistedState();
  else publishScoreNow(now);
  readOwnName();
  emitDeviceState();
  syncTimer();
}

function releaseRuntime(reason) {
  if (pendingScoreResult) flushPendingScoreResult();
  if (roleRefreshPending && roleBook) runDeferredRoleRefresh();
  if (runtimeState === 'active') {
    var out = engine.transportLost(reason || 'runtime_release');
    emitBytes(out);
    engine.deferAutoUntilNextStart();
  }
  if (gateway) gateway.clearWatches();
  diagStats.lastPlayingTick = null;
  if (runtimeGuard) runtimeGuard.release();
  initialized = false;
  transport.valid = false;
  transport.playing = false;
  playKnown = false;
  uiPendingSeq = 0;
  uiAckedSeq = 0;
  uiLeaseUntil = 0;
  roleRefreshPending = false;
  setTimer(0);
}

function hostActive(v) {
  var on = v === true || v === 1 || v === '1' || v === 'true';
  if (!on) {
    releaseRuntime('device_disabled');
    runtimeEnabled = false;
    setRuntimeState('passive', '');
    syncTimer();
    return;
  }
  runtimeEnabled = true;
  if (runtimeState !== 'active' || !initialized) init();
}

function hostClose() {
  releaseRuntime('device_closed');
  runtimeEnabled = false;
  setRuntimeState('passive', '');
  syncTimer();
}

function retryRuntime(andOpen) {
  var now = nowMs();
  if (runtimeState === 'active' && initialized) {
    forceTransportRead = true;
    // 显式重开：先取当前传输拍位与播放状态，再按当前轮询节拍同步一次。
    pollTransport(now);
    publishScoreNow(now, true);
    uiDirty = true;
    windowDirty = true;
    if (andOpen) {
      outlet(4, 'ylOpen', 'open');
      wakeUi(now, true);
    }
    return;
  }
  // 重复设备/不可用设备的这次调用是用户显式重试，只检查一次。
  init();
  if (andOpen && runtimeState === 'active' && initialized) {
    outlet(4, 'ylOpen', 'open');
    wakeUi(now, true);
  }
}

function openRequest() {
  retryRuntime(true);
}

function devDemo(v) {
  cmd('set', 'demoOn', v);
}

// ---------------------------------------------------------------------------
// 状态持久化（pattrstorage Blob -> pattr symbol）
// ---------------------------------------------------------------------------

function applyPersistedState() {
  if (!persistedState || persistedApplied) return;
  engine.setSettings(persistedState.settings || {}, 'restore');
  roleBook = SS.createRoleIdentity(persistedState);
  persistedApplied = true;
  roleView = { applied: {}, pending: [] };
  // 恢复分两步：先枚举轨道，再以一次性候选扫描读取各 MIDI 轨的 clips/notes，
  // 在完整快照上按结构指纹匹配角色。不预知候选 key，也不让未决候选长期参与轮询。
  restorePhase = (persistedState.records && persistedState.records.length) ? 'meta' : 'idle';
  roleRefreshPending = false;
  if (initialized) {
    if (scoreSync) {
      scoreSync.setRoles({});
      scoreSync.clearCandidateKeys();
    }
    scoreInitialized = false;
    lastScoreBatchAt = 0;
    lastNormalPollAt = 0;
    scoreNextBatchAt = 0;
    scoreNextDueAt = 0;
    scoreDrainFast = false;
    scoreNormalPollMs = SCORE_NORMAL_POLL_MS_SINGLE;
    scoreFollowup = false;
    roleSyncNotBefore = 0;
    uiDirty = true;
    windowDirty = true;
    publishScoreNow(nowMs());
    emitDeviceState();
  }
}

function ylState(text) {
  if (typeof text !== 'string' || !text) return;
  var payload = text.slice(0, 4) === 'YL1.' ? text.slice(4) : text;
  var full = text.slice(0, 4) === 'YL1.' ? text : 'YL1.' + text;
  var st = null;
  try { st = SS.decodeState(payload); } catch (e) { st = null; }
  if (!st) return;
  if (userTouched) return; // 本会话的用户显式配置优先，晚到的 Blob 不得覆盖
  if (persistedApplied && full === stateEncoded) return;
  stateSeen = true;
  stateEncoded = full;
  persistedState = st;
  persistedApplied = false;
  if (initialized) applyPersistedState();
}

function persistNow() {
  if (!initialized || !roleBook) return;
  // pattr autorestore 可能晚于 init 到达；在它出现前不把默认空状态写回，
  // 避免覆盖 Blob。用户显式修改立即可写；超过宽限仍无 Blob 则视为新设备。
  if (!stateSeen && !userTouched && nowMs() < stateGraceUntil) return;
  var encoded = 'YL1.' + SS.encodeState(roleBook.getState(engine.getSettings()));
  if (encoded === stateEncoded) return;
  stateEncoded = encoded;
  outlet(3, encoded);
}

// ---------------------------------------------------------------------------
// 谱面同步适配（ScoreSync API 由模块提供）
// ---------------------------------------------------------------------------

function readOwnName() {
  ownTrackName = '';
  if (!gateway) return;
  try {
    var p = gateway.getOwnTrackPath();
    if (p) ownTrackName = gateway.getString(p, 'name') || '';
  } catch (e) { lastError = String((e && e.message) || e); }
}

function rolePendingCount() {
  return roleView && roleView.pending ? roleView.pending.length : 0;
}

function trackSnapshotArray() {
  var arr = [];
  if (!scoreSync || !scoreSync.trackSnapshots) return arr;
  var map = scoreSync.trackSnapshots;
  for (var key in map) {
    if (Object.prototype.hasOwnProperty.call(map, key) && map[key]) arr.push(map[key]);
  }
  return arr;
}

function nonPlayingMidiKeys() {
  var out = [];
  var list = scoreSync && scoreSync.tracks ? scoreSync.tracks : [];
  for (var i = 0; i < list.length; i++) {
    var t = list[i];
    if (t && !t.isPlayingTrack) out.push(String(t.key));
  }
  return out;
}

function pendingCandidateKeys(view) {
  var map = {};
  var pending = (view && view.pending) || [];
  for (var i = 0; i < pending.length; i++) {
    var keys = pending[i].candidateKeys || [];
    for (var j = 0; j < keys.length; j++) map[String(keys[j])] = true;
  }
  return Object.keys(map);
}

function appliedSig(view) {
  var a = (view && view.applied) || {};
  var keys = Object.keys(a).sort();
  var parts = [];
  for (var i = 0; i < keys.length; i++) parts.push(keys[i] + '=' + a[keys[i]]);
  return parts.join(',');
}

/*
 * 角色切换期间只屏蔽角色发生变化的轨道：
 *  - 撤销/替换的旧角色立即退出调度；新增/替换的新角色从读取完成拍起加入；
 *  - 角色未变的轨继续使用上一完整快照的目标，长音与后续起音不中断；
 *  - handleScoreResult 在同步不完整/失败时也会调用，覆盖恢复、开窗等所有同步入口。
 */
function roleChangedTrackKeys(joining) {
  var out = [];
  if (!engine || !roleView) return out;
  var applied = roleView.applied || {};
  var seen = {};
  var tracks = (engine.snapshot && engine.snapshot.tracks) || [];
  for (var i = 0; i < tracks.length; i++) {
    var t = tracks[i];
    if (!t) continue;
    var key = String(t.key);
    if (seen[key]) continue;
    seen[key] = true;
    var oldRole = String(t.role || 'none');
    var newRole = String(applied[key] || 'none');
    if (oldRole !== newRole && (joining ? newRole : oldRole) !== 'none') out.push(key);
  }
  if (!joining) return out;
  var appliedKeys = Object.keys(applied);
  for (var j = 0; j < appliedKeys.length; j++) {
    var k = appliedKeys[j];
    if (seen[k]) continue;
    seen[k] = true;
    var role = String(applied[k] || 'none');
    if (role !== 'none') out.push(String(k));
  }
  return out;
}

function syncRoleTargetFilter() {
  if (!engine || !roleView) return [];
  var rel = engine.setRoleChangeTrackFilter(roleChangedTrackKeys());
  if (rel && rel.length) emitBytes(rel);
  return rel || [];
}

function applyEnginePublication(res) {
  if (!res || !res.changed || !res.snapshot) return false;
  // ScoreSync 只给完整快照；唯一的目标构造/显示判定索引在 engine.setPublishedIndex 内。
  var applied = false;
  if (engine._indexRebuildPending && engine.scoreVersion === Number(res.version)) {
    applied = engine.finishPublishedIndexes();
  } else {
    applied = engine.setPublishedIndex({ version: res.version, snapshot: res.snapshot });
  }
  if (applied) {
    scoreStats.published++;
    uiDirty = true;
    windowDirty = true;
  }
  return applied;
}

/* 未决身份的一次性候选核对：设置打开、刷新或轨道清单变化时调用，不在每轮重加。 */
function requestCandidateScan() {
  if (!scoreSync || restorePhase !== 'idle' || !roleBook) return false;
  var keys = pendingCandidateKeys(roleView);
  if (!keys.length) return false;
  scoreSync.setCandidateKeys(keys);
  scoreFollowup = true;
  return true;
}

function handleScoreResult(res, now, phaseAtCall) {
  if (!res) return;
  syncRoleTargetFilter();
  var stats = res.stats || {};
  var eligible = Number(stats.clipsEligible) || 0;
  if (eligible > 0) {
    var nextNormal = eligible > 1 ? SCORE_NORMAL_POLL_MS_MULTI : SCORE_NORMAL_POLL_MS_SINGLE;
    if (nextNormal !== scoreNormalPollMs) {
      scoreNormalPollMs = nextNormal;
      if (scoreSync) scoreSync.options.normalPollMs = nextNormal;
    }
  }
  scoreStats.notesReads += Number(stats.notesReads) || 0;
  var errs = res.readErrors || [];
  if (errs.length) {
    scoreErrorText = formatReadError(errs[0]);
    if (!scoreFailureSince) scoreFailureSince = now;
    enforceScoreFailureTimeout(now);
    scoreNextBatchAt = now + ((scoreSync && scoreSync.options.retryMs) || 300);
    scoreDrainFast = false;
    return;
  }
  if (!res.complete) {
    // 一批尚未读完（非错误）：保留旧版本，下一轮优先补齐强制片段。
    scoreNextBatchAt = now + 100;
    scoreDrainFast = false;
    return;
  }
  scoreFailureSince = 0;
  scoreErrorText = '';
  scoreNextBatchAt = 0;
  scoreDrainFast = false;
  if (engine.autoSuspended) { engine.resumeAutomation(); uiDirty = true; }
  applyEnginePublication(res);

  if (roleBook && phaseAtCall === 'idle' && restorePhase === 'idle') {
    if (res.identityChanged && !res.tracksChanged && scoreInitialized && rolePendingCount() === 0) {
      // 仅音符/片段内容变化、轨道与角色映射稳定且无未决记录：角色仍有效，
      // 只有“刷新已绑定记录指纹并持久化”需要重算。把它与编辑发布/索引重建分开，
      // 在下一空闲心跳执行；本轮仍立即发布谱面与索引。
      roleRefreshPending = true;
      roleRefreshDeferred++;
    } else if (res.identityChanged || !scoreInitialized) {
      var before = appliedSig(roleView);
      var view = roleBook.reconcile(trackSnapshotArray());
      roleView = view;
      var after = appliedSig(view);
      if (after !== before) {
        scoreSync.setRoles(view.applied || {});
        scoreFollowup = true;
        uiDirty = true;
      }
      syncRoleTargetFilter();
      // 未决记录不在这里重新加候选键；只有明确的刷新触发才开启下一轮核对。
      if (res.tracksChanged && rolePendingCount() > 0) requestCandidateScan();
      persistNow();
      if (settingsSubscribed) sendTracks();
    } else if (res.tracksChanged) {
      // 无关轨改名等只更新设置页轨道清单，不重算指纹、不清判定。
      sendTracks();
    }
  } else if (res.tracksChanged && settingsSubscribed && restorePhase === 'idle') {
    sendTracks();
  }
  if (Number(stats.pollsPending) > 0) {
    scoreNextBatchAt = now + SCORE_SYNC_POLL_FOLLOWUP_MS;
    scoreDrainFast = true;
  }
  scoreInitialized = true;
}

function enforceScoreFailureTimeout(now) {
  if (scoreFailureSince > 0 && now - scoreFailureSince >= 1000 && !engine.autoSuspended) {
    var rel = engine.suspendAutomation('snapshot_unavailable');
    emitBytes(rel);
    uiDirty = true;
  }
}

function flushPendingScoreResult() {
  if (!pendingScoreResult) return false;
  var p = pendingScoreResult;
  pendingScoreResult = null;
  handleScoreResult(p.res, p.now, p.phase);
  return true;
}

/*
 * 延后发布时，先在 engine.tick 之前只构造并切换调度目标（index.targets），
 * 让本轮示范调度直接读新谱面；判定/窗口索引在同拍 engine.tick 之后完成。
 * 这样既不会用旧谱面触发已失效的音符，也不会把整次索引重建挡在调度前。
 */
function preApplyPendingScoreTargets() {
  if (!pendingScoreResult) return false;
  var res = pendingScoreResult.res;
  if (!res || !res.complete || !res.changed || !res.snapshot) return false;
  return engine.applyPublishedTargets({ version: res.version, snapshot: res.snapshot });
}

/*
 * 驱动 ScoreSync 一次（元数据随每次调用重扫；音符按轮询/强制批次预算读取）。
 * 恢复顺序：meta（列轨）→ notes（一次性候选指纹核对）→ active（应用角色后首发）。
 * 普通同步只读取已绑定角色轨与显式候选；候选扫描完成即停。force 已移除：
 * 窗口重开/刷新只让这一次同步现在发生，不改变 notes 的轮询节奏。
 */
function publishScoreNow(now, keepPollAnchor) {
  if (!initialized || !gateway) return null;
  flushPendingScoreResult();
  scoreSyncRanThisTick = true;
  scoreFollowup = false;
  // 任何一次实际同步都已经使用当前角色，撤销停播无窗的角色同步相位。
  roleSyncNotBefore = 0;
  if (!scoreSync) {
    scoreSync = new ScoreSync(gateway, {
      roles: roleView.applied || {},
      activePollMs: 300,
      normalPollMs: scoreNormalPollMs,
      retryMs: 300,
      metaDebounceMs: SCORE_META_DEBOUNCE_MS,
      previewBeats: engine.settings.previewBeats,
      pastBeats: 1,
    });
    scoreInitialized = false;
  }
  var effectiveNormalPollMs = scoreNormalPollMs;
  if (transport.valid && transport.playing && effectiveNormalPollMs > SCORE_PLAYING_NORMAL_POLL_MS) {
    effectiveNormalPollMs = SCORE_PLAYING_NORMAL_POLL_MS;
  }
  if (scoreSync.options.normalPollMs !== effectiveNormalPollMs) {
    scoreSync.options.normalPollMs = effectiveNormalPollMs;
  }
  var metaDebounce = ((transport.valid && transport.playing) || now < uiLeaseUntil)
    ? SCORE_META_DEBOUNCE_MS : 0;
  if (scoreSync.options.metaDebounceMs !== metaDebounce) {
    scoreSync.options.metaDebounceMs = metaDebounce;
  }
  var t0 = nowMs();
  var phaseAtCall = restorePhase;
  scoreStats.batches++;
  var res = null;
  var envBase = {
    playing: transport.valid && transport.playing,
    currentBeat: transport.valid ? transport.beat : 0,
    previewBeats: engine.settings.previewBeats,
    pastBeats: 1,
    budgetMs: SCORE_SYNC_BUDGET_MS,
  };
  try {
    gateway.beginRead(phaseAtCall === 'idle' && transport.valid && transport.playing && transport.loop);
    try {
      if (phaseAtCall === 'meta') {
        scoreSync.clearCandidateKeys();
        scoreSync.setRoles({});
        res = scoreSync.sync(now, Object.assign({}, envBase, { roles: {} }));
      } else if (phaseAtCall === 'notes') {
        res = scoreSync.sync(now, Object.assign({}, envBase, { roles: {} }));
      } else {
        res = scoreSync.sync(now, Object.assign({}, envBase, { roles: roleView.applied || {} }));
      }
    } finally {
      gateway.endRead();
    }
  } catch (e) {
    res = {
      complete: false, changed: false, version: scoreSync.version, readErrors: [{ scope: 'sync', error: String((e && e.message) || e) }], stats: {},
    };
  }
  var dt = nowMs() - t0;
  scoreStats.lastMs = dt;
  if (res && res.stats && res.stats.metaMs > scoreStats.metaMaxMs) scoreStats.metaMaxMs = res.stats.metaMs;
  if (dt > scoreStats.maxMs) scoreStats.maxMs = dt;

  var succeeded = res && res.complete && !(res.readErrors && res.readErrors.length);
  // 读取期间宿主可能继续播放。只对新角色采样就绪拍，延迟发布也沿用这一拍。
  if (succeeded && res.changed && transport.valid && transport.playing && engine.scheduler.wasPlaying) {
    var joining = roleChangedTrackKeys(true);
    if (joining.length) engine.scheduler.markTracksReady(joining, readSetNumber('current_song_time'));
  }
  if (phaseAtCall === 'meta' && succeeded) {
    scoreSync.setCandidateKeys(nonPlayingMidiKeys());
    restorePhase = 'notes';
    scoreFollowup = true;
  } else if (phaseAtCall === 'notes' && succeeded) {
    // 候选 notes 已齐：只在完整快照上匹配持久身份；未决保持待确认，不长期轮询。
    var view = roleBook.reconcile(trackSnapshotArray());
    roleView = view;
    scoreSync.setRoles(view.applied || {});
    syncRoleTargetFilter();
    persistNow();
    if (settingsSubscribed) sendTracks();
    if (Object.keys(view.applied || {}).length) {
      restorePhase = 'active';
      scoreFollowup = true;
    } else {
      restorePhase = 'idle';
    }
  } else if (phaseAtCall === 'active' && succeeded) {
    restorePhase = 'idle';
  }
  if (res && res.complete && res.changed && scoreInitialized
      && dt >= SCORE_PUBLICATION_DEFER_SYNC_MS) {
    // 同步已用掉较多时间：先保留完整结果，下一拍再建索引/发布给引擎，
    // 避免同一次心跳叠加成长阻塞。ScoreSync 已发布完整版本，不存在半成品。
    pendingScoreResult = { res: res, now: now, phase: phaseAtCall };
    scorePublicationDeferred++;
    scoreNextBatchAt = 0;
    scoreDrainFast = false;
  } else {
    handleScoreResult(res, now, phaseAtCall);
  }
  scoreNextDueAt = res && res.stats ? Number(res.stats.nextDueAt) || 0 : 0;
  // 显式 UI 刷新/重开只重扫元数据；即使这次没读到到期音符，也不能推迟
  // 普通音符轮询的下一次到期（否则编辑后开窗/刷新会把 2s 上限推到 2.4s+）。
  if (!keepPollAnchor) {
    lastScoreBatchAt = now;
    var notesRead = res && res.stats ? Number(res.stats.notesReads) || 0 : 0;
    var activeUiEmpty = now < uiLeaseUntil && notesRead === 0;
    var playingEmpty = transport.valid && transport.playing && notesRead === 0;
    // 窗租约早期空扫、播放中空扫只更新时间戳，不改普通轮询锚点；实际读到音符才算完成一次核对。
    if (!activeUiEmpty && !playingEmpty) lastNormalPollAt = now;
  }
  return res;
}

function formatReadError(e) {
  if (!e) return 'unknown read error';
  var scope = e.scope || 'read';
  var path = e.path || '';
  var msg = e.error || String(e);
  return scope + (path ? ' @ ' + path : '') + ': ' + msg;
}

function maybeSyncScores(now) {
  if (!initialized) return;
  if (scoreFollowup) {
    if (roleSyncNotBefore > 0 && now < roleSyncNotBefore) return;
    roleSyncNotBefore = 0;
    publishScoreNow(now);
    return;
  }
  if (scoreNextBatchAt > 0) {
    if (now >= scoreNextBatchAt) publishScoreNow(now);
    return;
  }
  var interval = 180;
  var activeUi = now < uiLeaseUntil;
  var playing = transport.valid && transport.playing;
  var anchor = lastScoreBatchAt;
  // 停播仍需满足轮询字段上限；主同步在普通轮询到期后 50ms 触发，
  // 为 6ms 预算外尚未读完的片段（每拍至少读 1 个）留出补读与发布时间。
  // E1 单片段 10s 内核对 5 次（初始预热读取不计入该窗口）。
  if (!playing) {
    interval = activeUi ? 400 : scoreNormalPollMs + SCORE_NORMAL_SYNC_MARGIN_MS;
    // 停播空闲用普通轮询锚点，避免窗租约结束前最后一次 400ms 空扫把到期的音符再推后 1950ms。
    if (!activeUi) anchor = lastNormalPollAt;
  }
  if (!scoreInitialized) {
    // 首次同步通常已在 init/状态恢复中完成；这里兜底并限制等待。
    if (now - lastScoreBatchAt >= 100) publishScoreNow(now);
    return;
  }
  if (playing && (gateway.notesChanged || (scoreNextDueAt > 0 && now >= scoreNextDueAt))) {
    publishScoreNow(now);
    return;
  }
  // 停播空闲有 ScoreSync 回报的最早到期时刻时按到期唤醒，不再依赖“上次空扫”
  // 的粗粒度锚点；这样窗租约结束、播放→停播、显式刷新都不会把到期音符推后。
  if (!playing && !activeUi && scoreNextDueAt > 0) {
    // 与旧主节奏保留同样的 50ms 余量：单片段 10s 仍恰为 5 次核对，且给读取/发布留时间。
    if (now >= scoreNextDueAt + SCORE_NORMAL_SYNC_MARGIN_MS) publishScoreNow(now);
    return;
  }
  if (now - anchor >= interval) publishScoreNow(now);
}

// ---------------------------------------------------------------------------
// 传输轮询：属性分开读取；停播/关闭时低频；失败立即停自动
// ---------------------------------------------------------------------------

function failTransport(now, detail) {
  if (gateway) gateway.clearWatches();
  transportErrorText = detail || 'transport read failed';
  var wasValid = transport.valid;
  transport.valid = false;
  transport.playing = false;
  playKnown = false;
  forceTransportRead = false;
  lastError = transportErrorText;
  if (wasValid || engine.transport.valid) {
    var lost = engine.transportLost('transport_lost');
    emitBytes(lost);
  }
  // 传输失联按 100ms → 1s 退避重试，不在每个心跳上强制重读。
  transportBackoffMs = transportBackoffMs > 0
    ? Math.min(TRANSPORT_RETRY_MAX_MS, transportBackoffMs * 2)
    : TRANSPORT_RETRY_MIN_MS;
  transportRetryAt = now + transportBackoffMs;
  syncTimer();
  uiDirty = true;
  windowDirty = true;
}

function pollTransport(now) {
  // 传输无效时只有显式 force（重开/重试）或退避到期才碰 LOM；
  // transport.failures 的连续失败会指数拉长间隔，恢复成功即清零。
  if (!transport.valid && !forceTransportRead && now < transportRetryAt) return false;
  var force = forceTransportRead || !playKnown || !transport.valid;
  forceTransportRead = false;

  var observedPlaying = transport.playing;
  var needPlayState = !force && now - lastPlayStatePollAt >= PLAY_STATE_POLL_MS;
  if (needPlayState) {
    var p = readSetNumber('is_playing');
    lastPlayStatePollAt = now;
    if (p === null) { failTransport(now, 'is_playing read failed'); return false; }
    observedPlaying = !!p;
    if (observedPlaying !== transport.playing) force = true;
  }

  // 停播静止时不会有新的 paint。最后一帧已确认的窗口仍要能感知定位。
  var uiActive = now < uiLeaseUntil || uiCanWake();
  var needFullStopped = !transport.playing && (force || (uiActive && now - lastStopFullPollAt >= STOP_FULL_POLL_MS));
  var temp = {
    beat: transport.beat, bpm: transport.bpm, playing: transport.playing,
    loop: transport.loop, loopStart: transport.loopStart, loopEnd: transport.loopEnd,
    wallMs: transport.wallMs,
  };

  if (force) {
    // Read every property for a coherent starting sample; never partially apply.
    var b0 = readSetNumber('current_song_time');
    var p0 = readSetNumber('is_playing');
    var t0 = readSetNumber('tempo');
    var l0 = readSetNumber('loop');
    var ls0 = readSetNumber('loop_start');
    var ll0 = readSetNumber('loop_length');
    if (b0 === null || p0 === null || t0 === null || l0 === null || ls0 === null || ll0 === null
        || !(t0 > 0) || !(ll0 >= 0)) {
      failTransport(now, 'transport read failed');
      return false;
    }
    temp.beat = b0; temp.bpm = t0; temp.playing = !!p0; temp.loop = !!l0;
    observedPlaying = temp.playing;
    temp.loopStart = ls0; temp.loopEnd = ls0 + ll0; temp.wallMs = now;
    lastTempoPollAt = now; lastLoopPollAt = now; lastPlayStatePollAt = now;
    if (!temp.playing) lastStopFullPollAt = now;
  } else if (temp.playing) {
    var b1 = readSetNumber('current_song_time');
    if (b1 === null) { failTransport(now, 'current_song_time read failed'); return false; }
    temp.beat = b1; temp.wallMs = now;
    if (now - lastTempoPollAt >= TEMPO_POLL_MS) {
      var t1 = readSetNumber('tempo');
      if (t1 === null || !(t1 > 0)) { failTransport(now, 'tempo read failed'); return false; }
      temp.bpm = t1; lastTempoPollAt = now;
    }
    if (now - lastLoopPollAt >= LOOP_POLL_MS) {
      var l1 = readSetNumber('loop');
      var ls1 = readSetNumber('loop_start');
      var ll1 = readSetNumber('loop_length');
      if (l1 === null || ls1 === null || ll1 === null || !(ll1 >= 0)) {
        failTransport(now, 'loop read failed'); return false;
      }
      temp.loop = !!l1; temp.loopStart = ls1; temp.loopEnd = ls1 + ll1; lastLoopPollAt = now;
    }
  } else if (needFullStopped) {
    var b2 = readSetNumber('current_song_time');
    var t2 = readSetNumber('tempo');
    var l2 = readSetNumber('loop');
    var ls2 = readSetNumber('loop_start');
    var ll2 = readSetNumber('loop_length');
    if (b2 === null || t2 === null || l2 === null || ls2 === null || ll2 === null || !(t2 > 0) || !(ll2 >= 0)) {
      failTransport(now, 'stopped transport read failed');
      return false;
    }
    temp.beat = b2; temp.bpm = t2; temp.loop = !!l2; temp.loopStart = ls2; temp.loopEnd = ls2 + ll2;
    temp.wallMs = now; lastTempoPollAt = now; lastLoopPollAt = now; lastStopFullPollAt = now;
  }

  // Set-length/loop bounds validation; no NaN in scheduler.
  if (!isFinite(temp.beat) || temp.loopEnd - temp.loopStart < 0) {
    failTransport(now, 'transport validation failed');
    return false;
  }

  if (!force) temp.playing = observedPlaying;

  // 直接比较采样字段，避免每个 5ms 心跳把拍位和循环边界反复转成字符串。
  var loopChanged = temp.loop !== transport.loop || (temp.loop &&
    (temp.loopStart !== transport.loopStart || temp.loopEnd !== transport.loopEnd));
  if (loopChanged) windowDirty = true;
  if (!transport.valid || loopChanged || temp.playing !== transport.playing
      || temp.beat !== transport.beat || temp.bpm !== transport.bpm) uiDirty = true;
  transport.beat = temp.beat; transport.bpm = temp.bpm; transport.playing = temp.playing;
  transport.loop = temp.loop; transport.loopStart = temp.loopStart; transport.loopEnd = temp.loopEnd;
  transport.wallMs = temp.wallMs; transport.valid = true;
  playKnown = true;
  transportErrorText = '';
  transportBackoffMs = 0;
  transportRetryAt = 0;

  if (gateway && gateway.observeLoop && (!transport.playing || !transport.loop)) {
    gateway.clearWatches();
    scoreNextDueAt = now;
  }
  syncTimer();
  return true;
}

// ---------------------------------------------------------------------------
// UI 传输：有界、单份待绘状态；关闭/不可见由 ack 租约自然停推
// ---------------------------------------------------------------------------

function uiLeaseActive(now) { return runtimeState === 'active' && initialized && now < uiLeaseUntil; }

function uiCanWake() {
  return uiAckedSeq > 0 && uiAckedSeq === uiSeq && uiPendingSeq === 0;
}

function wakeUi(now, force) {
  // 旧动画由 UI 在 uiHello/长间隔时自行清理；核心保留最近的判定/起音，
  // 刚命中后打开窗口仍能看到余留反馈。
  uiLeaseUntil = now + UI_HELLO_LEASE_MS;
  uiPendingSeq = 0;
  uiAckedSeq = 0;
  uiDirty = true;
  windowDirty = true;
  nextUiSendAt = 0;
  if (now === undefined) now = nowMs();
  pumpUi(now, force !== false);
}

// 窗口子 patcher 的 loadbang 直接发裸消息 uiHello（不是 cmd uiHello）。
function uiHello() { cmd('uiHello'); }

function uiAck(seq) {
  var n = Number(seq);
  if (!uiPendingSeq || n !== uiPendingSeq) return;
  uiAckedSeq = n;
  uiPendingSeq = 0;
  uiLeaseUntil = nowMs() + UI_LEASE_MS;
}

function seqToWindowText(occ) {
  return [
    occ.id, occ.visualId, occ.pitch, round(occ.onsetBeat, 5), round(occ.endBeat, 5),
    occ.role, occ.velocity, occ.isPreviewCopy ? 1 : 0, occ.roundIndex,
    round(occ.baseOnsetBeat, 5), round(occ.baseEndBeat, 5),
  ];
}

function uiFrameIntervalMs() {
  if (uiDegradeLevel >= 2) return UI_FRAME_MS_DEGRADED_2;
  if (uiDegradeLevel >= 1) return UI_FRAME_MS_DEGRADED_1;
  return UI_FRAME_MS;
}

function activeCarryIds(anchor) {
  var ids = [];
  if (!transport.loop || anchor < transport.loopStart || anchor >= transport.loopEnd) return ids;
  try {
    var voices = engine.scheduler.getActiveVoices() || [];
    for (var i = 0; i < voices.length; i++) {
      if (voices[i] && voices[i].onsetBeat < transport.loopStart - 1e-9
          && voices[i].targetId !== undefined && voices[i].targetId !== null) {
        ids.push(String(voices[i].targetId));
      }
    }
  } catch (e) { ids = []; }
  ids.sort();
  return ids;
}

function buildWindow(anchorBeat, carry) {
  var preview = engine.settings.previewBeats + UI_MARGIN_BEATS;
  // 经过区高度约为预览区的 1/4（4/8/16 拍 → 1/2/4 拍），再留 0.25 拍余量。
  var pastBeats = engine.settings.previewBeats * 0.25 + 0.25;
  // 循环激活前已经真实起音且调度器仍按住的长音，只保留本轮尾音；折返后不复活。
  var loop = { enabled: transport.loop, start: transport.loopStart, end: transport.loopEnd, carry: carry };
  var disp = engine.visibleIndex.queryDisplay(anchorBeat, preview, loop, { pastBeats: pastBeats });
  var occ = [];
  for (var i = 0; i < disp.occurrences.length; i++) occ.push(seqToWindowText(disp.occurrences[i]));
  return {
    id: ++windowId,
    version: engine.scoreVersion || 0,
    anchorBeat: round(anchorBeat, 5),
    throughBeat: round(anchorBeat + preview, 5),
    previewBeats: engine.settings.previewBeats,
    loopActive: !!disp.loopActive,
    loopInfo: disp.loopInfo || null,
    loopMarkers: disp.loopMarkers || [],
    truncated: !!disp.truncated,
    occurrences: occ,
  };
}

function windowSignature(anchorBeat, carry) {
  return [engine.scoreVersion, engine.visibleIndex.targets.length, engine.settings.previewBeats,
    transport.loop ? 1 : 0, round(transport.loopStart, 4), round(transport.loopEnd, 4),
    carry.join(','), anchorBeat].join('|');
}

function buildUiSnapshot(now, currentWinId) {
  var fb = engine.getFeedbackView(now);
  var status = engine.getStatus();
  if (runtimeState !== 'active') {
    status = { code: 'route_' + runtimeState, text: runtimeMessage, action: runtimeState === 'unavailable' ? 'retry' : 'none' };
  } else if (rolePendingCount() > 0) {
    status = { code: 'track_issue', text: '确认谱面轨', action: 'settings' };
  } else if (transportErrorText || scoreFailureSince > 0 || engine.autoSuspended) {
    status = { code: engine.autoSuspended ? 'snapshot_suspended' : 'snapshot_error', text: '同步暂停', action: 'retry' };
  }
  var playing = transport.valid && transport.playing;
  // 与 ylwin occurrence 同一 5 位取整，避免三连音等 1/3 拍值因浮点尾差匹配不到音块。
  var sustainsOut = [];
  for (var si = 0; si < fb.sustains.length; si++) {
    var su = fb.sustains[si];
    var suOut = {};
    for (var sk in su) if (Object.prototype.hasOwnProperty.call(su, sk)) suOut[sk] = su[sk];
    suOut.onsetBeat = round(su.onsetBeat, 5);
    suOut.endBeat = round(su.endBeat, 5);
    sustainsOut.push(suOut);
  }
  return {
    seq: uiSeq,
    t: playing ? transport.wallMs : now,
    beat: round(transport.beat, 5),
    bpm: round(transport.bpm, 2),
    playing: playing ? 1 : 0,
    loop: transport.loop ? 1 : 0,
    loopStart: round(transport.loopStart, 4),
    loopEnd: round(transport.loopEnd, 4),
    beatValid: transport.valid ? 1 : 0,
    scoreVersion: engine.scoreVersion || 0,
    winId: currentWinId || 0,
    playingTrackName: ownTrackName || '—',
    handMode: engine.settings.handMode,
    demoOn: engine.settings.demoOn ? 1 : 0,
    demoArmed: engine.autoGate === 'waitStart' ? 1 : 0,
    accompanyOn: (engine.settings.accompanyOn && engine.settings.handMode !== 'both') ? 1 : 0,
    feedbackOn: engine.settings.feedbackOn ? 1 : 0,
    previewBeats: engine.settings.previewBeats,
    keyboardSize: engine.settings.keyboardSize,
    displayMode: engine.settings.displayMode,
    hitMs: engine.settings.hitMs,
    earlyLateMs: engine.settings.earlyLateMs,
    calibrationMs: engine.settings.calibrationMs,
    livePitches: engine.getLivePitches(),
    sustains: sustainsOut,
    onsets: fb.onsets,
    feedbackEpoch: fb.feedbackEpoch,
    hiddenUnsplit: engine.hiddenUnsplit,
    route: { state: runtimeState, message: runtimeMessage },
    status: status,
    chart: {
      total: engine.index.counts ? engine.index.counts.targets : 0,
      visible: engine.visibleTargets.length,
    },
    pendingRoles: rolePendingCount(),
  };
}

function resetWindowCache() {
  loopWindowIds.clear();
  loopWindowSize = 0;
  selectedWindowId = 0;
}

function canBufferFrames() {
  if (bufferUnavailable || typeof MaxString !== 'function') return false;
  if (frameBuffer) return true;
  try {
    frameBuffer = new MaxString('', '@name', ownerId + '-frame');
    if (!frameBuffer.name) throw new Error('unnamed frame');
    return true;
  } catch (e) {
    bufferUnavailable = true;
    return false;
  }
}

function pumpUi(now, force) {
  if (!uiLeaseActive(now)) {
    // 静止到期不等同于关窗。首次变化仅请求一次重绘，不排队、不发谱面。
    // 只有窗口真的 paint 并回送 uiHello 后，才恢复最新快照。
    if (runtimeState === 'active' && initialized && uiDirty && uiCanWake()) {
      uiAckedSeq = 0;
      outlet(1, 'ylwake');
    }
    return;
  }
  if (!force && now < nextUiSendAt) return;
  if (uiPendingSeq > 0 && now >= uiPendingSince && now - uiPendingSince < UI_STALL_RESEND_MS) {
    // 一帧在途时不排队；等待下一次 paint 的 ack。
    if (!force) return;
  }
  if (!uiDirty && !force) return;
  var currentBeat = transport.valid ? engine._estimateBeat(now) : transport.beat;
  // 已有两拍预读，每拍发一次完整窗口。小数循环边界必须切回对应的时间轴。
  var anchor = Math.floor(currentBeat);
  if (transport.loop && currentBeat >= transport.loopStart && currentBeat < transport.loopEnd) {
    anchor = Math.max(anchor, transport.loopStart);
  } else if (transport.loop && currentBeat >= transport.loopEnd) {
    anchor = Math.max(anchor, transport.loopEnd);
  }
  var carry = activeCarryIds(anchor);
  var sig = windowSignature(anchor, carry);
  var buffered = canBufferFrames();
  var reset = windowDirty || (uiPendingSeq > 0 && buffered);
  if (reset) resetWindowCache();
  var win = null;
  if (reset || sig !== lastWindowSig) {
    var cacheable = buffered && transport.loop && anchor >= transport.loopStart && anchor < transport.loopEnd;
    if (cacheable && loopWindowIds.has(sig)) {
      selectedWindowId = loopWindowIds.get(sig);
      loopWindowHits++;
    } else {
      win = buildWindow(anchor, carry);
      if (cacheable && win.occurrences.length <= 8192) {
        if (loopWindowIds.size >= 32 || loopWindowSize + win.occurrences.length > 8192) {
          resetWindowCache();
          reset = true;
        }
        loopWindowIds.set(sig, win.id);
        loopWindowSize += win.occurrences.length;
      }
      selectedWindowId = win.id;
    }
    lastWindowSig = sig;
    windowDirty = false;
  }
  uiSeq++;
  uiPendingSeq = uiSeq;
  uiPendingSince = now;
  var snap = buildUiSnapshot(now, selectedWindowId);
  if (buffered) {
    try {
      frameBuffer.parse(JSON.stringify({ snap: snap, win: win, reset: reset }));
      outlet(1, 'ylframe', frameBuffer.name, uiSeq);
    } catch (e) {
      bufferUnavailable = true;
      buffered = false;
      resetWindowCache();
      win = buildWindow(anchor, carry);
      selectedWindowId = snap.winId = win.id;
    }
  }
  if (!buffered) {
    if (win) outlet(1, 'ylwin', JSON.stringify(win));
    outlet(1, 'ylsnap', JSON.stringify(snap));
  }
  // hello 的一次性宽限期在真正发出帧后收回：窗口不 paint/ack 时最多一个租约周期即停推。
  if (uiLeaseUntil > now + UI_LEASE_MS) uiLeaseUntil = now + UI_LEASE_MS;
  nextUiSendAt = now + uiFrameIntervalMs();
  uiDirty = windowDirty || (transport.valid && transport.playing);
  diagStats.uiFrames++;
  diagStats.lastUiAt = now;
}

function sendDiag(now) {
  if (!diagOpen || !uiLeaseActive(now) || now < nextDiagAt) return;
  nextDiagAt = now + 250;
  var active = engine.getActiveDemoVoices();
  var last = engine.lastJudgment || { kind: 'none' };
  var d = {
    midiPath: midiPath === 1 ? 'direct' : 'arbitrated',
    frameBuffer: !!frameBuffer && !bufferUnavailable, loopWindowHits: loopWindowHits,
    watches: gateway ? gateway.noteWatches.size : 0, hostNoteReads: gateway ? gateway.notesCalls : 0,
    hostNoteMaxMs: gateway ? gateway.hostNoteMaxMs : 0,
    metaMaxMs: scoreStats.metaMaxMs, playingTicksOver25: diagStats.playingTicksOver25,
    longestPlayingGap: diagStats.longestPlayingGap,
    liveOn: engine.stats.liveNoteOn, liveOff: engine.stats.liveNoteOff,
    feedbackErrors: engine.stats.feedbackErrors || 0, feedbackError: engine.lastFeedbackError || '',
    t: now, beat: round(transport.beat, 4), bpm: round(transport.bpm, 2), playing: transport.valid && transport.playing ? 1 : 0,
    loop: transport.loop ? 1 : 0, loopStart: round(transport.loopStart, 3), loopEnd: round(transport.loopEnd, 3),
    targets: engine.index.counts ? engine.index.counts.targets : 0, visible: engine.visibleTargets.length,
    scoreVersion: engine.scoreVersion || 0, noteReads: scoreStats.notesReads, scoreBatches: scoreStats.batches,
    lastScoreMs: round(scoreStats.lastMs, 2), maxScoreMs: round(scoreStats.maxMs, 2), lastScoreErr: scoreErrorText,
    transportReads: transportReads, ticks: diagStats.ticks, tickAvg: diagStats.ticks ? round(diagStats.tickSumMs / diagStats.ticks, 2) : 0,
    tickMax: round(diagStats.tickMaxMs, 2), uiFrames: diagStats.uiFrames, lastUiAt: diagStats.lastUiAt,
    liveText: pitchListText(engine.getLivePitches()), demoText: active.length ? pitchListText(active.map(function (v) { return v.pitch; })) : '—',
    lastKind: last.kind || 'none', lastDeltaMs: (last.kind && last.kind !== 'none' && typeof last.deltaMs === 'number') ? round(last.deltaMs, 2) : null,
    lastTargetId: last.targetId || '', lastOccurrence: last.occurrenceKey || '',
    hitMs: engine.settings.hitMs, earlyLateMs: engine.settings.earlyLateMs, calibrationMs: engine.settings.calibrationMs,
    resyncs: engine.stats.resyncs, softEarly: engine.stats.softEarly, softLate: engine.stats.softLate,
    route: runtimeState, routeMessage: runtimeMessage, errors: scoreErrorText || transportErrorText || lastError || '',
    snapshots: scoreStats.published, schedulerGaps: engine.scheduler.stats.gaps || 0,
    pendingRoles: rolePendingCount(),
    uiDegrade: uiDegradeLevel, uiPaintMs: round(uiPerfPaintMs, 1), uiFrameIntervalMs: uiFrameIntervalMs(),
    uiPerfIntervalMs: round(uiPerfIntervalMs, 1), uiPerfReports: uiPerfReports,
    scoreFastSkips: scoreSync ? scoreSync.counters.notesFastSkips : 0,
    scoreParseSkips: scoreSync ? scoreSync.counters.notesParseSkips : 0,
    scoreSlowReads: scoreSync ? scoreSync.counters.notesSlowReads : 0,
    scoreSigBuilds: scoreSync ? scoreSync.counters.signatureBuilds : 0,
    scorePublicationDeferred: scorePublicationDeferred,
    scorePublicationPending: pendingScoreResult ? 1 : 0,
    roleRefreshPending: roleRefreshPending ? 1 : 0,
    roleRefreshDeferred: roleRefreshDeferred,
    roleRefreshRuns: roleRefreshRuns,
    roleRefreshMaxMs: round(roleRefreshMaxMs, 2),
  };
  outlet(1, 'yldiag', JSON.stringify(d));
}

// ---------------------------------------------------------------------------
// 角色设置：当前轨列表与整组应用
// ---------------------------------------------------------------------------

function buildTracksPayload() {
  var tracksOut = [];
  var source = scoreSync && Array.isArray(scoreSync.tracks) ? scoreSync.tracks : [];
  var applied = roleView.applied || {};
  var pendingByKey = {};
  var pendingList = roleView.pending || [];
  for (var pi = 0; pi < pendingList.length; pi++) {
    var pkeys = pendingList[pi].candidateKeys || [];
    for (var pk = 0; pk < pkeys.length; pk++) pendingByKey[String(pkeys[pk])] = true;
  }
  for (var i = 0; i < source.length; i++) {
    var t = source[i];
    if (!t) continue;
    var key = String(t.key);
    tracksOut.push({
      key: key, index: t.index, name: t.name || ('轨道 ' + (t.index + 1)),
      role: applied[key] || 'none', isPlayingTrack: t.isPlayingTrack ? 1 : 0,
      clips: Number(t.clips) || 0,
      midiClips: Number(t.midiClips) || 0,
      pending: pendingByKey[key] ? 1 : 0,
      missing: 0,
      isMidi: true,
    });
  }
  var pending = [];
  var pl = roleView.pending || [];
  for (var j = 0; j < pl.length; j++) {
    var p = pl[j];
    var reason = p.status === 'missing' ? 'missing' : 'pending';
    pending.push({ role: p.role, status: p.status, reason: p.reason || reason, fingerprint: p.fingerprint || '' });
  }
  return { tracks: tracksOut, pending: pending, pendingCount: pending.length };
}

function sendTracks() {
  if (!settingsSubscribed) return;
  outlet(1, 'yltracks', JSON.stringify(buildTracksPayload()));
}

function cmdSettingsOpen(on) {
  settingsSubscribed = !!on;
  if (!settingsSubscribed) return;
  sendTracks();
  // 打开设置时对未决候选做一次核对；完成后等待下次明确触发，不每轮重加。
  var now = nowMs();
  if (requestCandidateScan()) publishScoreNow(now, true);
}

function applyRolesJson(json) {
  if (!initialized || !roleBook) return;
  var sel = [];
  try { sel = typeof json === 'string' ? JSON.parse(json) : json; } catch (e) { return; }
  if (!Array.isArray(sel)) return;
  userTouched = true;
  // 改角色前先落定上一轮完整结果：否则下一拍可能先预应用旧角色的目标，
  // 在角色已经撤销/迁移后仍按旧角色触发 MIDI。落定后本命令内会立即用新角色再同步。
  var hadPending = !!pendingScoreResult;
  if (hadPending) flushPendingScoreResult();
  // 使用 ScoreSync 最近完整轨道快照（含 active track clips/notes），不额外读非参与轨。
  var view = roleBook.applyRoles(sel, trackSnapshotArray());
  roleView = view;
  if (scoreSync) {
    scoreSync.setRoles(view.applied || {});
    // 用户刚分配角色：立刻让待确认候选的 notes 进入一轮核对，完整发布后自动清空。
    scoreSync.setCandidateKeys(pendingCandidateKeys(view));
  }
  syncRoleTargetFilter();
  restorePhase = 'idle';
  roleRefreshPending = false;
  scoreNextBatchAt = 0;
  scoreDrainFast = false;
  scoreFollowup = false;
  persistNow();
  sendTracks();
  uiDirty = true; windowDirty = true;
  // 播放中、窗口活跃或刚落定过挂起结果时必须立即按新角色同步，保证下一拍
  // engine.tick 前目标已切换。只有停播无窗且没有挂起结果的首次整轨同步
  // 才让出一个 35ms 相位，用于单片段 1900+35ms 周期与 E1 10s 五次核对。
  var now = nowMs();
  if (hadPending || (transport.valid && transport.playing) || now < uiLeaseUntil) {
    roleSyncNotBefore = 0;
    publishScoreNow(now);
  } else {
    roleSyncNotBefore = now + 35;
    scoreFollowup = true;
  }
}

// 兼容旧测试与旧消息入口：单轨角色变更仍走整组应用（不猜测未列出的轨）。
function setrole(trackKey, role) {
  applyRolesJson(JSON.stringify([{ key: String(trackKey), role: String(role) }]));
}

// ---------------------------------------------------------------------------
// 命令入口
// ---------------------------------------------------------------------------

function setSetting(key, value) {
  if (!initialized) return;
  var partial = {};
  if (key === 'demoOn' || key === 'accompanyOn' || key === 'feedbackOn') {
    partial[key] = (value === true || value === 1 || value === '1' || value === 'on');
  } else if (key === 'handMode') {
    partial[key] = String(value);
  } else if (key === 'displayMode') {
    partial[key] = String(value);
  } else if (key === 'keyboardSize' || key === 'previewBeats' || key === 'hitMs' || key === 'earlyLateMs' || key === 'calibrationMs') {
    partial[key] = Number(value);
  } else {
    return;
  }
  userTouched = true;
  engine.setSettings(partial, 'user');
  persistNow();
  emitDeviceState();
  uiDirty = true;
  // 音域仅改变键盘投影，已有窗口包含全部音高。
  if (key !== 'keyboardSize') windowDirty = true;
  if (transport.valid && transport.playing) {
    var now = nowMs();
    pumpUi(now, true);
  }
}

function cmd() {
  var args = Array.prototype.slice.call(arguments);
  var op = args[0];
  if (op === 'set') {
    setSetting(args[1], args[2]);
    return;
  }
  if (op === 'role') {
    // 旧版单轨轮换命令保留兼容：改为整组应用只改这一条。
    var key = String(args[1]); var role = String(args[2]);
    applyRolesJson(JSON.stringify([{ key: key, role: role }]));
    return;
  }
  if (op === 'applyRoles') {
    applyRolesJson(args[1]);
    return;
  }
  if (op === 'panic') {
    var out = engine.panic();
    emitBytes(out);
    persistNow();
    emitDeviceState();
    uiDirty = true; windowDirty = true;
    return;
  }
  if (op === 'retry') {
    var wasActive = runtimeState === 'active' && initialized;
    retryRuntime(false);
    if (wasActive) {
      // 显式重试：传输立即取一次；仅确实有未决候选时开启一次候选核对。
      if (requestCandidateScan()) publishScoreNow(nowMs(), true);
      uiDirty = true;
    }
    return;
  }
  if (op === 'uiHello') {
    var helloNow = nowMs();
    // 新窗口/重建的 UI 上下文从正常档开始：清掉上一窗口遗留的降级限速，等新窗口重新报告。
    uiDegradeLevel = 0;
    uiPerfPaintMs = 0;
    uiPerfIntervalMs = 0;
    if (runtimeState === 'active' && initialized && helloNow >= uiLeaseUntil) {
      forceTransportRead = true;
      pollTransport(helloNow);
      // 窗口重开只让元数据现在重扫一次；音符轮询节奏与强制读取批次保持原计划。
      publishScoreNow(helloNow, true);
    }
    wakeUi(helloNow, true);
    return;
  }
  if (op === 'uiFrameRetry') {
    if (Number(args[1]) !== uiPendingSeq) return;
    if (Number(args[2])) bufferUnavailable = true;
    uiPendingSeq = 0;
    windowDirty = uiDirty = true;
    nextUiSendAt = 0;
    return;
  }
  if (op === 'uiAck') { uiAck(args[1]); return; }
  if (op === 'uiPerf') {
    // 浮窗只在降级级别变化时报告：等级、paint EWMA、帧间隔 EWMA。
    var lvl = Number(args[1]);
    uiDegradeLevel = lvl >= 2 ? 2 : (lvl >= 1 ? 1 : 0);
    var pm = Number(args[2]);
    var im = Number(args[3]);
    if (isFinite(pm) && pm >= 0) uiPerfPaintMs = pm;
    if (isFinite(im) && im >= 0) uiPerfIntervalMs = im;
    uiPerfReports++;
    nextUiSendAt = nowMs();
    uiDirty = true;
    return;
  }
  if (op === 'settingsOpen') { cmdSettingsOpen(args[1]); return; }
  if (op === 'diag') {
    diagOpen = !!(args[1] === true || args[1] === 1 || args[1] === '1');
    nextDiagAt = 0;
    if (diagOpen) sendDiag(nowMs());
    return;
  }
  if (op === 'refresh') {
    // 显式刷新：立即重扫元数据并让未决候选做一次核对；普通 notes 仍遵循轮询/退避。
    var refreshNow = nowMs();
    forceTransportRead = true;
    pollTransport(refreshNow);
    requestCandidateScan();
    publishScoreNow(refreshNow, true);
    uiDirty = true; windowDirty = true;
    return;
  }
  if (op === 'chart') { windowDirty = true; uiDirty = true; return; }
}

function msg_int(v) { handleInput(v, emitBytes); }

// 原生直通的观察副本只更新按键与判定。即使开关刚变，也不重发排队中的副本。
function ylObserved(v) { handleInput(v, observeOnly); }
function observeOnly() {}

function handleInput(v, send) {
  if (typeof v !== 'number') return;
  if (v < 0 || v > 255) return;
  var now = nowMs();
  var beforeOn = engine.stats.liveNoteOn;
  var beforeOff = engine.stats.liveNoteOff;
  engine.handleLiveByte(v, now, send);
  // CC/弯音/触后/未完成的数据字节不改变可见状态；只有算作音符按下/松开的
  // 完整 MIDI 消息才使 UI 脏，并启动停播时的余光/淡出尾帧。
  if (engine.stats.liveNoteOn !== beforeOn || engine.stats.liveNoteOff !== beforeOff) {
    uiDirty = true;
    if (engine.settings.feedbackOn) feedbackTailUntil = now + 1100;
  }
}

function msg_float(v) { /* ignore */ }

function panic() { cmd('panic'); }

// ---------------------------------------------------------------------------
// 主心跳
// ---------------------------------------------------------------------------

function finishTick(now, t0) {
  var dt = now - t0;
  if (transport.valid && transport.playing) {
    if (diagStats.lastPlayingTick !== null) {
      var gap = t0 - diagStats.lastPlayingTick;
      if (gap > 25) diagStats.playingTicksOver25++;
      if (gap > diagStats.longestPlayingGap) diagStats.longestPlayingGap = gap;
    }
    diagStats.lastPlayingTick = t0;
  } else {
    diagStats.lastPlayingTick = null;
  }
  diagStats.ticks++;
  diagStats.tickSumMs += dt;
  if (dt > diagStats.tickMaxMs) diagStats.tickMaxMs = dt;
}

function runDeferredRoleRefresh() {
  if (!roleRefreshPending || !initialized || !roleBook) return;
  roleRefreshPending = false;
  var started = nowMs();
  var before = appliedSig(roleView);
  var view = roleBook.reconcile(trackSnapshotArray());
  roleView = view;
  syncRoleTargetFilter();
  var after = appliedSig(view);
  if (after !== before) {
    if (scoreSync) scoreSync.setRoles(view.applied || {});
    scoreFollowup = true;
    uiDirty = true;
  }
  persistNow();
  if (settingsSubscribed) sendTracks();
  var ms = nowMs() - started;
  roleRefreshRuns++;
  if (ms > roleRefreshMaxMs) roleRefreshMaxMs = ms;
}

function bang() {
  if (runtimeState !== 'active' || !initialized) return;
  var hadPending = !!pendingScoreResult;
  // 上次改谱留下的身份指纹刷新优先占一个空闲拍：即使轮询持续有到期片段，
  // 也先暂停一次谱面同步完成指纹/持久化，避免刷新被饱和轮询无限推迟。
  var rolePriority = roleRefreshPending && !hadPending;
  var pendingFlushed = false;
  scoreSyncRanThisTick = false;
  var tickStart = nowMs();
  var renew = runtimeGuard.renew(tickStart);
  if (renew.revoked) {
    // 在判定为重复/不可用并停表之前，先把上拍完整结果与待刷新指纹落定；
    // 之后不再触发持久化或轨道消息，避免重复设备写状态。
    if (hadPending) flushPendingScoreResult();
    if (roleRefreshPending && roleBook) runDeferredRoleRefresh();
    if (gateway) gateway.clearWatches();
    var rel = engine.transportLost('ownership_lost');
    emitBytes(rel);
    engine.deferAutoUntilNextStart();
    initialized = false;
    transport.valid = false;
    playKnown = false;
    setRuntimeState(renew.state === 'duplicate' ? 'duplicate' : 'unavailable', '');
    setTimer(0);
    finishTick(tickStart, tickStart);
    return;
  }
  // 新谱面必须在本拍调度前切换调度目标（index.targets）；判定/窗口索引在
  // engine.tick 之后完成，因此既不会触发旧音符，也不把整次重建压在调度前。
  if (hadPending) preApplyPendingScoreTargets();
  var t0 = nowMs();
  var polled = pollTransport(t0);
  if (polled && roleSyncNotBefore > 0
    && ((transport.valid && transport.playing) || t0 < uiLeaseUntil)) {
    // 停播无窗的角色相位等待期间开始播放/打开窗口：取消等待，并在
    // engine.tick 前用新角色同步（结果过重时也先预切换目标），绝不按旧角色发声。
    roleSyncNotBefore = 0;
    publishScoreNow(t0);
    if (pendingScoreResult) {
      preApplyPendingScoreTargets();
      hadPending = true;
    }
  }
  if (polled) {
    if (transport.valid) {
      var bytes = engine.tick({
        beat: transport.beat, bpm: transport.bpm, playing: transport.playing,
        wallMs: t0, loop: transport.loop, loopStart: transport.loopStart, loopEnd: transport.loopEnd, valid: true,
      });
      emitBytes(bytes);
      if (midiPath === 2) syncMidiPath();
      if (transport.playing) uiDirty = true;
    }
    // 调度已使用本拍切换后的新目标；此刻完成判定/窗口索引与发布记账。
    if (hadPending) {
      pendingFlushed = flushPendingScoreResult();
      if (pendingFlushed) scoreSyncRanThisTick = true;
    }
    if (!pendingFlushed && !rolePriority) maybeSyncScores(t0);
  } else if (hadPending) {
    pendingFlushed = flushPendingScoreResult();
    if (pendingFlushed) scoreSyncRanThisTick = true;
  }
  // 已记录的快照读取持续失败不依赖本轮传输是否成功，满 1s 必须挂起自动声部。
  enforceScoreFailureTimeout(t0);
  if (transport.valid && transport.playing) uiDirty = true;
  if (t0 < feedbackTailUntil && t0 < uiLeaseUntil) uiDirty = true;
  pumpUi(t0);
  sendDiag(t0);
  // 指纹/持久身份刷新与改谱发布分拍执行：本拍若已做谱面同步则留到下一空闲心跳。
  if (roleRefreshPending && !scoreSyncRanThisTick) runDeferredRoleRefresh();
  // 普通轮询补读状态变化后立即收/放慢心跳，不等下一次传输轮询。
  syncTimer();
  finishTick(nowMs(), tickStart);
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {};
}
