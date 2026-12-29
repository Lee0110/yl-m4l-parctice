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
