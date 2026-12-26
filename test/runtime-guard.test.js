'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { RuntimeGuard } = require('../src/core/runtime-guard.js');

function memStore() {
  const map = new Map();
  return {
    map,
    read(k) { return map.has(k) ? JSON.parse(map.get(k)) : null; },
    write(k, v) { map.set(k, JSON.stringify(v)); },
    remove(k) { map.delete(k); },
  };
}

test('PRD2 §06：同一 Set 第一台取得资格，后续副本只提示且不自抢占', () => {
  const store = memStore();
  const a = new RuntimeGuard({ store, ownerId: 'a' });
  const b = new RuntimeGuard({ store, ownerId: 'b' });
  assert.equal(a.claim('set-1', 1000).state, 'active');
  assert.equal(b.claim('set-1', 1001).state, 'duplicate');
  assert.equal(b.isActive(), false);
  assert.equal(a.isActive(), true);
  // 原设备释放，副本不会自己重新申请
  a.release();
  assert.equal(b.state, 'duplicate');
  assert.equal(b.claim('set-1', 1100).state, 'active');
});

test('PRD2 §06：重复设备不续租，原设备续租可长期运行；不同 Set 互不影响', () => {
  const store = memStore();
  const a = new RuntimeGuard({ store, ownerId: 'a', leaseMs: 1500, heartbeatMs: 250 });
  const b = new RuntimeGuard({ store, ownerId: 'b' });
  assert.equal(a.claim('set-A', 0).state, 'active');
  assert.equal(b.claim('set-A', 100).state, 'duplicate');
  for (let t = 250; t <= 5000; t += 250) {
    const r = a.renew(t);
    assert.equal(r.revoked, false);
    assert.equal(r.state, 'active');
  }
  assert.equal(b.claim('set-A', 5000).state, 'duplicate');
  const c = new RuntimeGuard({ store, ownerId: 'c' });
  assert.equal(c.claim('set-B', 5000).state, 'active');
  assert.equal(a.state, 'active');
});

test('PRD2 §06：移除原设备无清理回调时租约过期；重新加载设备一次检查即可接管，旧设备续租被撤销', () => {
  const store = memStore();
  const a = new RuntimeGuard({ store, ownerId: 'a', leaseMs: 1500, heartbeatMs: 250 });
  const b = new RuntimeGuard({ store, ownerId: 'b', leaseMs: 1500 });
  assert.equal(a.claim('set', 0).state, 'active');
  // 原设备卡顿/消失，没有继续续租
  assert.equal(b.claim('set', 400).state, 'duplicate');
  assert.equal(b.claim('set', 1501).state, 'active');
  const old = a.renew(2000);
  assert.equal(old.revoked, true);
  assert.equal(old.state, 'duplicate');
  assert.equal(a.isActive(), false);
  // b 仍是唯一 active
  assert.equal(b.renew(2000).state, 'active');
});

test('PRD2 §06：共享存储缺失或写后无法确认时保持 unavailable，不启动第二套任务', () => {
  const a = new RuntimeGuard({ store: null, ownerId: 'a' });
  assert.equal(a.claim('set', 0).state, 'unavailable');
  assert.equal(a.isActive(), false);
  const bad = {
    read() { return null; },
    write() { throw new Error('denied'); },
    remove() {},
  };
  const b = new RuntimeGuard({ store: bad, ownerId: 'b' });
  assert.equal(b.claim('set', 1).state, 'unavailable');
  const racing = {
    rec: null,
    read() { return this.rec; },
    write(k, v) { this.rec = { owner: 'other', hb: v.hb }; },
    remove() {},
  };
  const c = new RuntimeGuard({ store: racing, ownerId: 'c' });
  assert.equal(c.claim('set', 1).state, 'duplicate');
  // 没有 Set 标识也不能假定共享键安全
  assert.equal(a.claim('', 1).state, 'unavailable');
});

test('PRD2 §06：release 只清自己的记录，不误清已接管的新 owner', () => {
  const store = memStore();
  const a = new RuntimeGuard({ store, ownerId: 'a', leaseMs: 100 });
  const b = new RuntimeGuard({ store, ownerId: 'b', leaseMs: 100 });
  assert.equal(a.claim('s', 0).state, 'active');
  assert.equal(b.claim('s', 101).state, 'active');
  a.release();
  assert.equal(store.read('set:s').owner, 'b');
  b.release();
  assert.equal(store.read('set:s'), null);
});

test('PRD2 §06：写入后读回为空是暂不可用，不能误报成另一台设备在运行', () => {
  const emptyReadback = {
    write() {}, remove() {}, read() { return null; },
  };
  const g = new RuntimeGuard({ store: emptyReadback, ownerId: 'me' });
  const r = g.claim('set-x', 100);
  assert.equal(r.state, 'unavailable');
  assert.equal(g.isActive(), false);
  assert.match(g.lastError, /readback empty/);
  // 读回确实是别人的 owner 时才判 duplicate
  const other = {
    write() {}, remove() {}, read() { return { owner: 'other', hb: 100, leaseMs: 1500 }; },
  };
  const h = new RuntimeGuard({ store: other, ownerId: 'me' });
  assert.equal(h.claim('set-x', 100).state, 'duplicate');
});
