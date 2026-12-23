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
