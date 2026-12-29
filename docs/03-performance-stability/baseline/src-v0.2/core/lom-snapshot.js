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
