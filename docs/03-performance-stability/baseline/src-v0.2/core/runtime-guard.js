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
