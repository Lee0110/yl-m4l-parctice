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
  /* NODE_DEPS_START */
  if (typeof module !== 'undefined' && module.exports) policyApi = require('./policy.js');
  /* NODE_DEPS_END */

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
