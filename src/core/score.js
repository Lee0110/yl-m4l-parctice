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

/*
 * 计算单个 Arrangement clip 的可见目标出现（已展开片段循环、裁切与静音过滤）。
 * 不修改传入的 clip/notes。
 */
function unfoldClip(clip, ctx, outTargets, stats) {
  if (!stats.byPitch) stats.byPitch = [];
  if (!clip) return;
  if (clip.is_midi_clip === 0 || clip.is_midi_clip === false) {
    stats.clipsNonMidi++;
    return;
  }
  if (truthy(clip.muted)) {
    stats.clipsMuted++;
    return;
  }

  var start = numOrNaN(clip.start_time);
  var end = numOrNaN(clip.end_time);
  var startMarker = numOrNaN(clip.start_marker);
  var endMarker = numOrNaN(clip.end_marker);
  if (!isFinite(start) || !isFinite(end) || !isFinite(startMarker) || !isFinite(endMarker)) {
    stats.clipsInvalid++;
    return;
  }
  if (startMarker < 0) startMarker = 0; // 防御：正常 LOM 不会给出负 marker
  var span = end - start;
  if (!(span > SCORE_EPS)) {
    stats.clipsEmpty++;
    return;
  }

  var looping = truthy(clip.looping);
  var loopStart = numOrNaN(clip.loop_start);
  var loopEnd = numOrNaN(clip.loop_end);
  var validLoop = looping && isFinite(loopStart) && isFinite(loopEnd)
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
  for (var ni = 0; ni < notes.length; ni++) {
    var note = notes[ni];
    if (!note) continue;
    stats.notesConsidered++;
    if (truthy(note.mute)) {
      stats.notesMuted++;
      continue;
    }
    var pitch = numOrNaN(note.pitch);
    var noteStart = numOrNaN(note.start_time);
    var duration = numOrNaN(note.duration);
    if (!isFinite(pitch) || !isFinite(noteStart) || !isFinite(duration)) {
      stats.notesInvalid++;
      continue;
    }
    if (pitch < 0 || pitch > 127 || duration <= SCORE_EPS) {
      stats.notesInvalid++;
      continue;
    }
    pitch = Math.round(pitch);
    var velRaw = numOrNaN(note.velocity);
    var velocity = isFinite(velRaw) ? Math.max(1, Math.min(127, Math.round(velRaw))) : 100;
    var noteKey = (note.note_id !== undefined && note.note_id !== null)
      ? String(note.note_id)
      : ((note.id !== undefined && note.id !== null) ? String(note.id) : String(ni));

    for (var pi = 0; pi < passes.length; pi++) {
      var pass = passes[pi];
      var passLen = pass.e1 - pass.e0;
      var local = noteStart - pass.clipStart;
      // 只在本次回放覆盖的片段内起音的目标会触发（[clipStart, clipStart+passLen)）
      if (local < -SCORE_EPS || local >= passLen - SCORE_EPS) continue;
      var endLocal = Math.min(local + duration, passLen);
      if (endLocal <= local + SCORE_EPS) continue;
      var onsetBeat = start + pass.e0 + local;
      var endBeat = start + pass.e0 + endLocal;
      var id = ctx.trackKey + '/' + ctx.clipKey + '/' + noteKey + '/' + pi;
      var target = {
        id: id,
        role: ctx.role,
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
      };
      outTargets.push(target);
      stats.targets++;
      stats.byRole[ctx.role]++;
      stats.byPitch[pitch] = (stats.byPitch[pitch] || 0) + 1;
    }
  }
}

/*
 * 构建只读目标索引。
 * snapshot: { tracks: [ { index, name, key?, role, isPlayingTrack?, clips: [...] } ] }
 * 返回 { targets, counts, issues }
 */
function buildArrangementTargets(snapshot, settings) {
  var tracks = (snapshot && snapshot.tracks) || [];
  var targets = [];
  var issues = [];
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
    var role = track.role;
    if (!activeRole(role)) continue; // 不参与 / 未注册
    if (truthy(track.isPlayingTrack)) {
      // PRD 5.1.2 / 5.2.2：弹奏轨自身不能被指定为谱面轨
      issues.push({ type: 'playing_track_role', trackIndex: ti, trackName: track.name || '' });
      continue;
    }
    stats.tracksActive++;
    var clips = track.clips || [];
    for (var ci = 0; ci < clips.length; ci++) {
      var clip = clips[ci];
      if (!clip) continue;
      stats.clipsTotal++;
      var trackKey = (track.key !== undefined && track.key !== null) ? String(track.key) : String(ti);
      var clipKey = (clip.key !== undefined && clip.key !== null) ? String(clip.key) : String(ci);
      unfoldClip(clip, {
        trackIndex: ti,
        trackName: track.name || '',
        trackKey: trackKey,
        clipKey: clipKey,
        role: role,
      }, targets, stats);
    }
  }

  targets.sort(function (a, b) {
    if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;
    if (a.pitch !== b.pitch) return a.pitch - b.pitch;
    return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
  });

  updateRangeCounts(stats, settings);
  return { targets: targets, counts: stats, issues: issues };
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
