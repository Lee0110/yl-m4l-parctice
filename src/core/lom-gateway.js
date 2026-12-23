'use strict';

/*
 * LiveAPI 网关实现：把 v8 的 LiveAPI 只读调用包装成 lom-snapshot.js 需要的接口。
 * 不包含任何 set / call 写操作；只调用 get / getstring / getcount 和只读的
 * Clip.get_notes_extended。
 *
 * 每次读取快照使用一个临时 API 缓存（beginRead/endRead），避免路径变化导致缓存陈旧，
 * 同时在一次读取内复用同一路径的 LiveAPI 对象。
 */

function toNum(v, fallback) {
  if (Array.isArray(v)) v = v[0];
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function extractNotesFromValue(res) {
  if (res === null || res === undefined) return [];
  // 有些运行时直接返回 notes 数组
  if (Array.isArray(res)) {
    if (!res.length) return [];
    // 若数组首项是对象或字典文本，优先解析
    if (typeof res[0] === 'object' && res[0] !== null) {
      if (Array.isArray(res[0].notes)) return res[0].notes;
      return res;
    }
    if (typeof res[0] === 'string') {
      try {
        var parsedArr = JSON.parse(res[0]);
        return extractNotesFromValue(parsedArr);
      } catch (e) { /* not JSON */ }
    }
    return res;
  }
  if (typeof res === 'string') {
    try {
      return extractNotesFromValue(JSON.parse(res));
    } catch (e2) {
      return [];
    }
  }
  if (typeof res === 'object') {
    if (Array.isArray(res.notes)) return res.notes;
    // Max Dict 风格对象（有 get 方法）
    if (typeof res.get === 'function') {
      try {
        var n = res.get('notes');
        if (n !== undefined && n !== null) return extractNotesFromValue(n);
      } catch (e3) { /* ignore */ }
    }
    // 对象键为 "0","1",... 的数组形态
    var keys = Object.keys(res);
    if (keys.length && keys[0] === '0') {
      var out = [];
      for (var i = 0; i < keys.length; i++) if (res[String(i)]) out.push(res[String(i)]);
      return out;
    }
  }
  return [];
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
  return toNum(api.getcount(child), 0);
};

MaxLomGateway.prototype.getNumber = function (path, prop) {
  var api = this._api(path);
  return toNum(api.get(prop), 0);
};

MaxLomGateway.prototype.getString = function (path, prop) {
  var api = this._api(path);
  var v;
  if (typeof api.getstring === 'function') v = api.getstring(prop);
  else v = api.get(prop);
  if (Array.isArray(v)) v = v[0];
  return (v === undefined || v === null) ? '' : String(v);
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
  // 去掉 LiveAPI.path 可能带的引号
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
    this.lastError = String(e);
    return [];
  }
  try {
    return extractNotesFromValue(res);
  } catch (e2) {
    this.lastError = String(e2);
    return [];
  }
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    MaxLomGateway: MaxLomGateway,
    extractNotesFromValue: extractNotesFromValue,
  };
}
