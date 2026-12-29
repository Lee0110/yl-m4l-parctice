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

function compareTargetOrder(a, b) {
  if (a.onsetBeat !== b.onsetBeat) return a.onsetBeat - b.onsetBeat;
  if (a.pitch !== b.pitch) return a.pitch - b.pitch;
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

function emptyDelta() {
  return {
    clipsConsidered: 0, clipsMuted: 0, clipsNonMidi: 0, clipsInvalid: 0, clipsEmpty: 0,
    notesConsidered: 0, notesMuted: 0, notesInvalid: 0, targets: 0,
    byPitch: [], byRole: { left: 0, right: 0, unsplit: 0 },
  };
}

// 片段缓存内单个音符的目标只由这些字段、片段元数据与遍历序号决定。
function sameNoteForTargets(a, b) {
  if (a === b && !a) return true;
  if (!a || !b) return false;
  var fields = ['pitch', 'start_time', 'duration', 'velocity', 'mute', 'note_id', 'id'];
  for (var i = 0; i < fields.length; i++) {
    var av = a[fields[i]];
    var bv = b[fields[i]];
    if (av === bv) {
      // 对象型 note_id（如带 toString 的对象）可能原地改值；无法证明未变时重建该音符。
      if (av !== null && (typeof av === 'object' || typeof av === 'function')) return false;
    } else if (!(av !== av && bv !== bv)) {
      return false;
    }
  }
  return true;
}

/*
 * 计算单个 Arrangement clip 的可见目标出现（已展开片段循环、裁切与静音过滤）。
 * 不修改传入的 clip/notes。
 */
/*
 * 向 outTargets 生成一个音符的目标。返回 0=假值跳过、1=有效、2=静音、3=非法。
 * 供全量展开与按音符增量重建复用，避免两处语义漂移。
 */
function emitNoteTargets(note, ni, start, passes, ctx, outTargets, stats) {
  if (!note) return 0;
  var isf = isFinite;
  var num = Number;
  var mround = Math.round;
  var mmin = Math.min;
  var mmax = Math.max;
  var str = String;
  stats.notesConsidered++;
  var nmute = note.mute;
  if (nmute === true || nmute === 1 || nmute === '1') {
    stats.notesMuted++;
    return 2;
  }
  var pitch = num(note.pitch);
  var noteStart = num(note.start_time);
  var duration = num(note.duration);
  if (!isf(pitch) || !isf(noteStart) || !isf(duration)) {
    stats.notesInvalid++;
    return 3;
  }
  if (pitch < 0 || pitch > 127 || duration <= SCORE_EPS) {
    stats.notesInvalid++;
    return 3;
  }
  pitch = mround(pitch);
  var velRaw = num(note.velocity);
  var velocity = isf(velRaw) ? mmax(1, mmin(127, mround(velRaw))) : 100;
  var noteKey = (note.note_id !== undefined && note.note_id !== null)
    ? str(note.note_id)
    : ((note.id !== undefined && note.id !== null) ? str(note.id) : str(ni));

  for (var pi = 0; pi < passes.length; pi++) {
    var pass = passes[pi];
    var passLen = pass.e1 - pass.e0;
    var local = noteStart - pass.clipStart;
    // 只在本次回放覆盖的片段内起音的目标会触发（[clipStart, clipStart+passLen)）
    if (local < -SCORE_EPS || local >= passLen - SCORE_EPS) continue;
    var endLocal = mmin(local + duration, passLen);
    if (endLocal <= local + SCORE_EPS) continue;
    var onsetBeat = start + pass.e0 + local;
    var endBeat = start + pass.e0 + endLocal;
    var id = ctx.trackKey + '/' + ctx.clipKey + '/' + noteKey + '/' + pi;
    outTargets.push({
      id: id,
      role: ctx.role,
      trackKey: ctx.trackKey,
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
    });
    stats.targets++;
    stats.byRole[ctx.role]++;
    stats.byPitch[pitch] = (stats.byPitch[pitch] || 0) + 1;
  }
  return 1;
}

function unfoldClip(clip, ctx, outTargets, stats, cacheOut) {
  var isf = isFinite;
  var num = Number;
  var mround = Math.round;
  var mmin = Math.min;
  var mmax = Math.max;
  var str = String;
  if (!stats.byPitch) stats.byPitch = [];
  if (!clip) return;
  if (clip.is_midi_clip === 0 || clip.is_midi_clip === false) {
    stats.clipsNonMidi++;
    return;
  }
  if (clip.muted === true || clip.muted === 1 || clip.muted === '1') {
    stats.clipsMuted++;
    return;
  }

  var start = num(clip.start_time);
  var end = num(clip.end_time);
  var startMarker = num(clip.start_marker);
  var endMarker = num(clip.end_marker);
  if (!isf(start) || !isf(end) || !isf(startMarker) || !isf(endMarker)) {
    stats.clipsInvalid++;
    return;
  }
  if (startMarker < 0) startMarker = 0; // 防御：正常 LOM 不会给出负 marker
  var span = end - start;
  if (!(span > SCORE_EPS)) {
    stats.clipsEmpty++;
    return;
  }

  var looping = clip.looping === true || clip.looping === 1 || clip.looping === '1';
  var loopStart = num(clip.loop_start);
  var loopEnd = num(clip.loop_end);
  var validLoop = looping && isf(loopStart) && isf(loopEnd)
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
  if (cacheOut) {
    cacheOut.start = start;
    cacheOut.passes = passes;
    cacheOut.groupOffsets = new Uint32Array(notes.length + 1);
    cacheOut.noteStatus = new Uint8Array(notes.length);
    cacheOut.groupedTargets = [];
  }
  for (var ni = 0; ni < notes.length; ni++) {
    var before = outTargets.length;
    var status = emitNoteTargets(notes[ni], ni, start, passes, ctx, outTargets, stats);
    if (cacheOut) {
      cacheOut.noteStatus[ni] = status;
      for (var gi = before; gi < outTargets.length; gi++) cacheOut.groupedTargets.push(outTargets[gi]);
      cacheOut.groupOffsets[ni + 1] = cacheOut.groupedTargets.length;
    }
  }
}

/*
 * 同一片段元数据/角色/顺序不变、音符数组等长时，只重建真正变化的音符：
 * 未变音符复用原目标对象，避免单音编辑重建整段 25k 目标造成调度前额外阻塞。
 * 任何结构不匹配都返回 null，由调用方退回完整 unfoldClip（不改变正确性边界）。
 */
function patchClipTargets(clip, ent, ctx) {
  var notes = clip.notes || [];
  var oldNotes = ent.notes;
  if (!Array.isArray(notes) || !oldNotes || notes.length !== oldNotes.length) return null;
  if (!ent.delta || !ent.passes || !ent.groupOffsets || !ent.groupedTargets || !ent.noteStatus) return null;
  if (ent.groupOffsets.length !== notes.length + 1 || ent.noteStatus.length !== notes.length) return null;

  var grouped = [];
  var offsets = new Uint32Array(notes.length + 1);
  var statuses = new Uint8Array(notes.length);
  var tempStats = {
    notesConsidered: 0, notesMuted: 0, notesInvalid: 0, targets: 0,
    byPitch: [], byRole: { left: 0, right: 0, unsplit: 0 },
  };
  for (var i = 0; i < notes.length; i++) {
    if (sameNoteForTargets(oldNotes[i], notes[i])) {
      var from = ent.groupOffsets[i];
      var to = ent.groupOffsets[i + 1];
      for (var j = from; j < to; j++) grouped.push(ent.groupedTargets[j]);
      statuses[i] = ent.noteStatus[i];
    } else {
      statuses[i] = emitNoteTargets(notes[i], i, ent.start, ent.passes, ctx, grouped, tempStats);
    }
    offsets[i + 1] = grouped.length;
  }

  var delta = emptyDelta();
  delta.clipsConsidered = ent.delta.clipsConsidered;
  delta.clipsMuted = ent.delta.clipsMuted;
  delta.clipsNonMidi = ent.delta.clipsNonMidi;
  delta.clipsInvalid = ent.delta.clipsInvalid;
  delta.clipsEmpty = ent.delta.clipsEmpty;
  for (var k = 0; k < notes.length; k++) {
    var status = statuses[k];
    if (status === 0) continue;
    delta.notesConsidered++;
    if (status === 2) { delta.notesMuted++; continue; }
    if (status === 3) { delta.notesInvalid++; continue; }
    var count = offsets[k + 1] - offsets[k];
    if (count > 0) {
      var first = grouped[offsets[k]];
      delta.targets += count;
      delta.byRole[ctx.role] += count;
      delta.byPitch[first.pitch] = (delta.byPitch[first.pitch] || 0) + count;
    }
  }
  var part = grouped.slice();
  part.sort(compareTargetOrder);
  return {
    targets: part,
    delta: delta,
    start: ent.start,
    passes: ent.passes,
    groupOffsets: offsets,
    noteStatus: statuses,
    groupedTargets: grouped,
  };
}

/*
 * 构建只读目标索引。
 * snapshot: { tracks: [ { index, name, key?, role, isPlayingTrack?, clips: [...] } ] }
 * 返回 { targets, counts, issues }
 */
function buildArrangementTargets(snapshot, settings, prevCache) {
  var tracks = (snapshot && snapshot.tracks) || [];
  var isArr = Array.isArray;
  var str = String;
  var issues = [];
  var parts = [];
  var nextCache = {};
  var prev = prevCache || null;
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
    // 只有 ScoreSync 生成的快照声明 notes 数组不可变（变化时换新数组）才复用片段缓存；
    // 调用方手工传入并可原地修改的快照始终全量重建，避免遗漏原地编辑。
    var cacheableTrack = track._snapshotImmutable === true;
    var role = track.role;
    if (!activeRole(role)) continue; // 不参与 / 未注册
    if (truthy(track.isPlayingTrack)) {
      // PRD 5.1.2 / 5.2.2：弹奏轨自身不能被指定为谱面轨
      issues.push({ type: 'playing_track_role', trackIndex: ti, trackName: track.name || '' });
      continue;
    }
    stats.tracksActive++;
    var clips = track.clips || [];
    var trackKey = (track.key !== undefined && track.key !== null) ? str(track.key) : str(ti);
    var trackName = track.name || '';
    for (var ci = 0; ci < clips.length; ci++) {
      var clip = clips[ci];
      if (!clip) continue;
      stats.clipsTotal++;
      var clipKey = (clip.key !== undefined && clip.key !== null) ? str(clip.key) : str(ci);
      var cacheKey = trackKey + '\u0000' + clipKey;
      var metaKey = [clip.is_midi_clip, clip.muted, clip.start_time, clip.end_time,
        clip.start_marker, clip.end_marker, clip.looping, clip.loop_start, clip.loop_end].join('|');
      var ent = cacheableTrack && prev && Object.prototype.hasOwnProperty.call(prev, cacheKey) ? prev[cacheKey] : null;
      var sameClip = !!(ent && ent.metaKey === metaKey
        && ent.trackIndex === ti && ent.trackName === trackName && ent.role === role
        && ent.trackKey === trackKey && ent.clipKey === clipKey);
      var reuse = !!(sameClip && ent.notes === clip.notes);
      var part, delta;
      if (reuse) {
        part = ent.targets;
        delta = ent.delta;
        nextCache[cacheKey] = ent;
      } else if (sameClip && cacheableTrack) {
        var clipCtx = {
          trackIndex: ti, trackName: trackName, trackKey: trackKey, clipKey: clipKey, role: role,
        };
        var patched = patchClipTargets(clip, ent, clipCtx);
        if (patched) {
          part = patched.targets;
          delta = patched.delta;
          nextCache[cacheKey] = {
            notes: clip.notes, metaKey: metaKey, trackIndex: ti, trackName: trackName,
            role: role, trackKey: trackKey, clipKey: clipKey, targets: part, delta: delta,
            start: patched.start, passes: patched.passes,
            groupOffsets: patched.groupOffsets, noteStatus: patched.noteStatus,
            groupedTargets: patched.groupedTargets,
          };
        } else {
          part = [];
          delta = emptyDelta();
          var patchCache = {};
          unfoldClip(clip, clipCtx, part, delta, patchCache);
          part.sort(compareTargetOrder);
          patchCache.notes = clip.notes; patchCache.metaKey = metaKey;
          patchCache.trackIndex = ti; patchCache.trackName = trackName; patchCache.role = role;
          patchCache.trackKey = trackKey; patchCache.clipKey = clipKey;
          patchCache.targets = part; patchCache.delta = delta;
          nextCache[cacheKey] = patchCache;
        }
      } else {
        part = [];
        delta = emptyDelta();
        var cacheData = cacheableTrack ? {} : null;
        unfoldClip(clip, {
          trackIndex: ti,
          trackName: trackName,
          trackKey: trackKey,
          clipKey: clipKey,
          role: role,
        }, part, delta, cacheData);
        part.sort(compareTargetOrder);
        if (cacheableTrack) {
          cacheData.notes = clip.notes; cacheData.metaKey = metaKey;
          cacheData.trackIndex = ti; cacheData.trackName = trackName; cacheData.role = role;
          cacheData.trackKey = trackKey; cacheData.clipKey = clipKey;
          cacheData.targets = part; cacheData.delta = delta;
          nextCache[cacheKey] = cacheData;
        }
      }
      parts.push(part);
      stats.clipsConsidered += delta.clipsConsidered;
      stats.clipsMuted += delta.clipsMuted;
      stats.clipsNonMidi += delta.clipsNonMidi;
      stats.clipsInvalid += delta.clipsInvalid;
      stats.clipsEmpty += delta.clipsEmpty;
      stats.notesConsidered += delta.notesConsidered;
      stats.notesMuted += delta.notesMuted;
      stats.notesInvalid += delta.notesInvalid;
      stats.targets += delta.targets;
      stats.byRole.left += delta.byRole.left;
      stats.byRole.right += delta.byRole.right;
      stats.byRole.unsplit += delta.byRole.unsplit;
      for (var dp = 0; dp < 128; dp++) {
        if (delta.byPitch[dp]) stats.byPitch[dp] = (stats.byPitch[dp] || 0) + delta.byPitch[dp];
      }
    }
  }

  var total = 0;
  for (var pi = 0; pi < parts.length; pi++) total += parts[pi].length;
  var targets = new Array(total);
  var to = 0;
  for (var pj = 0; pj < parts.length; pj++) {
    var pa = parts[pj];
    for (var pk = 0; pk < pa.length; pk++) targets[to++] = pa[pk];
  }
  targets.sort(compareTargetOrder);

  updateRangeCounts(stats, settings);
  var result = { targets: targets, counts: stats, issues: issues };
  // 未改片段的目标对象与统计增量可复用；非枚举，不改变现有返回结构/序列化。
  try {
    Object.defineProperty(result, '_cache', {
      value: nextCache, enumerable: false, configurable: true, writable: true,
    });
  } catch (e) {
    result._cache = nextCache;
  }
  return result;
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
