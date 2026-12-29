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

MaxLomGateway.prototype.beginRead = function () {
  this._readCache = new Map();
};

MaxLomGateway.prototype.endRead = function () {
  this._readCache = null;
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

MaxLomGateway.prototype.getNotes = function (clipPath) {
  var api = this._api(clipPath);
  this.notesCalls++;
  var res;
  try {
    res = api.call('get_notes_extended', 0, 128, 0, 1000000);
  } catch (e) {
    this.lastError = 'get_notes_extended failed: ' + String((e && e.message) || e);
    throw new Error(this.lastError);
  }
  try {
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
