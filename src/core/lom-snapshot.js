'use strict';

/*
 * LOM → Arrangement 快照的只读适配层（纯逻辑）。
 *
 * 通过一个最小网关接口读取 Live，不直接依赖 LiveAPI，便于 Node 用假网关单测：
 *   gateway.getCount(path, child)       → number        子对象数量
 *   gateway.getNumber(path, prop)       → number        数值/bool 属性
 *   gateway.getString(path, prop)       → string        字符串属性
 *   gateway.getNotes(clipPath)          → note 字典数组（LOM get_notes_extended 解析后）
 *   gateway.getObjectId(path)           → string|number|null 当前对象 id（仅作本次会话内身份）
 *   gateway.getOwnTrackPath()           → string        设备所在弹奏轨的路径
 *
 * 本模块只读，不调用任何 setter / 写入函数。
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
    var v = gateway.getNumber(path, prop);
    return toFiniteNumber(v, fallback !== undefined ? fallback : 0);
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

function resolveRole(roles, info) {
  if (!roles) return 'none';
  if (typeof roles === 'function') {
    var r = roles(info);
    return (r === 'left' || r === 'right' || r === 'unsplit') ? r : 'none';
  }
  var candidates = [info.key, info.name, String(info.index)];
  for (var i = 0; i < candidates.length; i++) {
    var k = candidates[i];
    if (k !== undefined && k !== null && Object.prototype.hasOwnProperty.call(roles, k)) {
      var v = roles[k];
      if (v === 'left' || v === 'right' || v === 'unsplit') return v;
      return 'none';
    }
  }
  return 'none';
}

function readClipNotes(gateway, clipPath) {
  var notes;
  try {
    notes = gateway.getNotes(clipPath);
  } catch (e) {
    notes = [];
  }
  if (!Array.isArray(notes)) notes = [];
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
 * roles: 角色映射（函数 trackInfo→role，或以 track.key / track.name / track.index 为键的对象）
 * 返回 { tracks: [ ... ], readErrors: [...] }
 */
function readArrangementSnapshot(gateway, roles) {
  var snapshot = { tracks: [], readErrors: [] };
  var trackCount = 0;
  try {
    trackCount = toFiniteNumber(gateway.getCount('live_set', 'tracks'), 0);
  } catch (e) {
    snapshot.readErrors.push('tracks count: ' + String(e));
    return snapshot;
  }
  var ownPath = '';
  try { ownPath = String(gateway.getOwnTrackPath() || ''); } catch (e2) { ownPath = ''; }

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
    var isPlayingTrack = ownPath && (tpath === ownPath);
    if (!isPlayingTrack && trackId !== null && trackId !== undefined) {
      // 也允许通过 id 判断（路径在轨道增删时会变，但同一次读取内 ownPath 是最新的）
      try {
        var ownId = gateway.getObjectId(ownPath);
        if (ownId !== null && ownId !== undefined && String(ownId) === String(trackId)) isPlayingTrack = true;
      } catch (e4) { /* ignore */ }
    }

    var track = {
      key: info.key,
      index: ti,
      name: info.name,
      role: role,
      isPlayingTrack: !!isPlayingTrack,
      clips: [],
    };

    var clipCount = 0;
    try {
      clipCount = toFiniteNumber(gateway.getCount(tpath, 'arrangement_clips'), 0);
    } catch (e5) {
      snapshot.readErrors.push(tpath + ' clips count: ' + String(e5));
      clipCount = 0;
    }
    for (var ci = 0; ci < clipCount; ci++) {
      var cpath = tpath + ' arrangement_clips ' + ci;
      var clipId = null;
      try { clipId = gateway.getObjectId(cpath); } catch (e6) { clipId = null; }
      var isMidi = gatewayBool(gateway, cpath, 'is_midi_clip', 1);
      var clip = {
        key: (clipId !== null && clipId !== undefined) ? String(clipId) : (cpath),
        is_midi_clip: isMidi,
        muted: gatewayBool(gateway, cpath, 'muted', 0),
        start_time: gatewayNum(gateway, cpath, 'start_time', 0),
        end_time: gatewayNum(gateway, cpath, 'end_time', 0),
        start_marker: gatewayNum(gateway, cpath, 'start_marker', 0),
        end_marker: gatewayNum(gateway, cpath, 'end_marker', 0),
        looping: gatewayBool(gateway, cpath, 'looping', 0),
        loop_start: gatewayNum(gateway, cpath, 'loop_start', 0),
        loop_end: gatewayNum(gateway, cpath, 'loop_end', 0),
        notes: [],
      };
      if (isMidi) {
        try {
          clip.notes = readClipNotes(gateway, cpath);
        } catch (e7) {
          snapshot.readErrors.push(cpath + ' notes: ' + String(e7));
        }
      }
      track.clips.push(clip);
    }
    snapshot.tracks.push(track);
  }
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
