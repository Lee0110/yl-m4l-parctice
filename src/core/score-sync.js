'use strict';

/*
 * ScoreSync：Arrangement 谱面的增量只读同步器（PRD2 §07 / M1，纯逻辑）。
 *
 * 输入：与 lom-gateway.js 相同的只读网关接口
 *   gateway.getCount(path, child) / getNumber(path, prop) / getString(path, prop)
 *   gateway.getObjectId(path) / getNotes(clipPath) / getOwnTrackPath()
 * 可选：调用方在每次 sync() 外层负责 gateway.beginRead()/endRead()（MaxLomGateway 需要）。
 * 只调用上述只读方法，不调用任何 setter / call 写入；不依赖 score.js 或任何构建期变量。
 *
 * 同步与发布：
 *  - 每次 sync() 读轨道/片段元数据（对象 ID、轨名、has_midi_input、clip 的 9 个属性）。
 *  - clip 元数据变化默认去抖 metaDebounceMs=300ms：连续拖动 start/end/loop 等期间保留
 *    已提交 meta/notes，不重读、不发布；观察值稳定满 300ms 后才提交新 meta 并标
 *    needsRead 立即重读该片段。观察值回到已提交值则撤销 pending。新建片段、新激活/
 *    重新参与轨的片段立即读；只改片段索引/路径只更新定位，不要求重读 notes。
 *  - notes 默认按片段轮询核对。循环播放且已绑定有效 notes 通知时，
 *    变化优先唤醒读取，静态内容仍每 1200ms 复核。其余场景沿用原节奏：
 *      · 播放中且可见/活跃（视窗与片段 [start_time,end_time) 相交，或显式 activeClipKeys）：
 *        约 300ms（activePollMs）。
 *      · 其他参与片段：约 1900ms（normalPollMs，留 5ms tick 余量保证 ≤2s）。
 *      · 停播：一律 1900ms，不启用 300ms；元数据未稳定的片段暂停普通轮询。
 *      轮询字段：pitch/start_time/duration/velocity/mute/probability/velocity_deviation/
 *      release_velocity 与增删/撤销/note_id 等（按 score 与 identity 两类签名分别判断）。
 *  - 普通轮询到期不阻塞发布：complete 只表示「无仍待强制读取(needsRead)的片段、无未解决
 *    读取错误」。一轮内按预算读部分到期片段后，只要强制项清空即可发布已观察到的变化，
 *    剩余普通到期片段留到下一轮（stats.pollsPending）。
 *  - 每轮读取预算：默认自适应，按参与片段数与调用节奏（env.callIntervalMs 提示或最近
 *    sync 间隔的滑动估计 / activePollMs）计算并限制在 2–24；选项 maxNotesReadsPerRound
 *    可显式覆盖（测试/特殊调用），默认 null 表示自适应。强制片段优先于普通到期片段。
 *  - 读取失败记录 readErrors 并保留最后一次有效发布；失败片段保持 needsRead 与 lastError，
 *    退避 retryMs 后重试；重试成功且无其他强制待读后一次发布完整新状态（含失败期间
 *    已成功读取的其他片段变化）。不发布半成品；过期批次（强制批处理中 meta/角色/顺序
 *    变化）作废并计入 stats.batchStale。
 *  - 角色只按 track.key 查找（对象映射或函数）。非活动角色轨、弹奏轨、非 MIDI 轨不枚举
 *    arrangement_clips、不调用 getNotes；角色从无到有/恢复 ready 时加载该轨；
 *    left/right/unsplit 之间切换不重读 notes。
 *  - 角色值可为 'left'|'right'|'unsplit'|'none'，或 { role, status:'ready'|'pending'|'missing' }
 *    / { role, pending:true } / { role, missing:true }；pending/missing 暂停参与
 *    （有效角色 none），轨道清单保留原角色并标记。
 *  - 一次性候选核对：setCandidateKeys(keys)（别名 prepareCandidateScan）只读取指定且尚未
 *    参与、非弹奏的 MIDI 轨的 clips/notes，结果带入 snapshot/trackSnapshots（role 仍为
 *    none，不进 score 版本）；完整一轮无强制待读/错误后自动清空，模块不会自动重加。
 *    清空后已读候选证据被冻结保留（clipState='retained'）：不再读/轮询，tracks/identity/
 *    state 签名与候选态一致（不触发额外发布），供外部持续 reconcile 指纹；重新
 *    setCandidateKeys 或候选轨重新参与时，已缓存 eligible 片段立即强制重读一次。
 *    真正失活（active→none）或候选轨变为弹奏轨/非 MIDI 时仍清空缓存。
 *
 * 三份观测签名与发布标志：
 *  - score：仅 active 参与轨的 clip 元数据 + notes 的 score 字段（pitch/start_time/
 *    duration/velocity/mute，不含 note_id/probability/velocity_deviation/release_velocity，
 *    与音符顺序、轨名、轨序、clip 索引/路径无关）。只有 score 变化才 version++、
 *    changed=true（engine 谱面版本）；首次完整发布视为 score 变化（version=1）。
 *  - tracks：MIDI 轨清单（含 clips/midiClips 等）变化 → tracksChanged=true，更新 tracks。
 *  - identity：active/candidate 的 clips 元数据 + 指纹所需 notes 字段（pitch/start/duration/
 *    velocity/mute/probability/velocity_deviation/release_velocity，不含 note_id、clip key、
 *    顺序）以及轨道 role/pending/missing/isPlayingTrack 状态 → identityChanged=true，
 *    供外部重新指纹匹配（不升 engine 版本，不清判定）。
 *  - state：snapshot 内容（含全部 notes 字段/note_id/clip key/轨名/轨序）变化 →
 *    stateChanged=true。只要 score/tracks/identity/state 任一变化，就重建并更新
 *    snapshot/tracks/trackSnapshots（changed 仍只表示 score 变化）。
 *
 * API：
 *   var sync = new ScoreSync(gateway, {
 *     roles: { '<trackKey>': 'left' | ... } | function(info),
 *     activePollMs: 300, normalPollMs: 1900, retryMs: 300,
 *     maxNotesReadsPerRound: null, // null/缺省=自适应 2–24；数值=显式覆盖
 *     metaDebounceMs: 300,         // 0 = 立即提交元数据变化
 *     previewBeats: 8, pastBeats: 2, assumeAllMidiWhenNoneReported: true,
 *   });
 *   sync.setRoles(roles); sync.setCandidateKeys(keys); sync.clearCandidateKeys();
 *   var res = sync.sync(nowMs, {
 *     playing: false, currentBeat: 12.5, previewBeats: 8, pastBeats: 2,
 *     activeClipKeys: ['...'], visibleClipKeys: ['...'],
 *     callIntervalMs: 100, // 可选：调用节奏提示（否则用最近 sync 间隔估计）
 *     roles: {...},        // 可选：覆盖构造时的角色表
 *   });
 *   sync.version / sync.snapshot / sync.tracks / sync.trackSnapshots 为最近一次发布值；
 *   sync.getTrackSnapshot(key) 取某轨最近一次发布的完整快照（含 clips/notes）。
 *
 * 返回字段（无 index，无 buildArrangementTargets 调用；宿主用 snapshot 在 engine 侧建索引）：
 *   {
 *     complete,       // 本轮无强制待读/错误；普通到期或去抖中片段不阻塞
 *     changed,        // 发布且 score 变化（engine 版本，version 自增）
 *     version,        // 最近一次 score 版本；首次完整发布前为 0
 *     snapshot,       // 最近一次发布：{tracks, readErrors:[], complete:true}；首次前 null
 *     tracks,         // 最近一次发布的 MIDI 轨清单：{key,index,name,role,effectiveRole,
 *                     //   roleStatus,pending,missing,isPlayingTrack,hasMidiInput,clips,midiClips}
 *     trackSnapshots, // 最近一次发布：按 track.key 的完整轨道快照（含 clips/notes）
 *     tracksChanged,  // 本次发布更新了轨道清单
 *     identityChanged,// 本次发布更新了身份相关数据（指纹输入/角色状态）
 *     stateChanged,   // 本次发布更新了 snapshot/tracks/trackSnapshots 任一
 *     readErrors,     // 当前未解决的读取错误（含失败片段保留的错误）
 *     stats,          // 本次调用统计 + cumulative
 *     busies,         // 仍待强制读取（needsRead，含失败退避中）的片段 key；不含普通到期
 *   }
 * 首次发布前 snapshot/tracks/trackSnapshots 为空（null/[]/{}），version=0。
 * 调用方：changed===true 才更新 engine 谱面版本；tracksChanged 更新 UI 轨列表；
 * identityChanged 才重新指纹匹配；stateChanged 才替换 snapshot/trackSnapshots；
 * complete===false 时保留旧值。完整扫描成功发布后一次性候选键自动清空。
 *
 * 限制：
 *  - 元数据每次 sync() 都读；notes 才按轮询。调用频率越高元数据读取次数线性增加。
 *  - 缓存以 getObjectId 为键；对象 ID 缺失时退化为路径（重排/替换靠元数据签名发现）。
 *  - has_midi_input 全为 0 时视为旧网关未提供该属性，默认所有轨当候选 MIDI；可用
 *    assumeAllMidiWhenNoneReported:false 关闭。任一轨报告 MIDI 后按属性过滤。
 *  - 元数据变化延迟 = metaDebounceMs（默认 300ms）+ 调用间隔；notes 变化延迟 =
 *    activePollMs/normalPollMs + 调用间隔。宿主调用间隔过大时实际延迟随之变大。
 *  - 不新建谱面索引/数组排序；下游由 snapshot 构建索引。未在真实 Max/Live 运行。
 *
 * v0.3 性能：
 *  - 每次 getNotes 后先与上次成功读取的规范化音符逐项比较（单趟、不分配、不排序）。
 *    数值按 normalize 的同一口径转换后比较，note_id 按严格类型比较；“新数组、相同内容”
 *    与复用旧数组都走快速路径：跳过规范化、三份签名与排序/序列化，只更新读取时间，
 *    notesChanged 不变、不发布。
 *  - 任一字段、note_id 或顺序不同即进入慢路径：重新规范化并用单趟顺序/交换律散列
 *    同时算三份签名（无排序、无大字符串），三类签名的语义与发布规则不变。
 *  - env.budgetMs（或构造选项 budgetMs，默认 0=不限）为单次 sync 的读取时间预算：
 *    超预算后不再开始新的 notes 读取（至少读取 1 个到期片段），强制片段留到下一轮，
 *    保证心跳/调度不被大批次长时间占用。预算只限制本轮读取数量，不改变轮询上限。
 *  - 非强制到期片段按超期比例（已超过轮询周期多少）降序调度，同超期才偏向活跃片段；
 *    未读完的普通到期片段由核心在下一心跳继续，避免活跃片段永久压住远端/普通片段。
 */

var SCORE_SYNC_DEFAULTS = {
  activePollMs: 300,
  normalPollMs: 1900,
  retryMs: 300,
  maxNotesReadsPerRound: null,
  metaDebounceMs: 300,
  previewBeats: 8,
  pastBeats: 2,
  assumeAllMidiWhenNoneReported: true,
  budgetMs: 0,
};

var SCORE_SYNC_MIN_BUDGET = 2;
var SCORE_SYNC_MAX_BUDGET = 24;
var SCORE_SYNC_DEFAULT_CADENCE_MS = 16;

function scoreSyncErrorText(e) {
  if (e === null || e === undefined) return 'unknown read error';
  if (typeof e === 'string') return e;
  return String(e.message || e);
}

function scoreSyncToFiniteNumber(v, fallback) {
  if (Array.isArray(v)) v = v[0];
  var n = Number(v);
  return isFinite(n) ? n : fallback;
}

function scoreSyncToBoolNumber(v) {
  if (Array.isArray(v)) v = v[0];
  if (v === true || v === 'true') return 1;
  if (v === false || v === 'false') return 0;
  var n = Number(v);
  return isFinite(n) ? (n ? 1 : 0) : 0;
}

function scoreSyncKeyFromId(id, fallback) {
  if (id === null || id === undefined || id === 0 || id === '0' || id === '') return fallback;
  return String(id);
}

function scoreSyncNormalizeRole(role) {
  if (role === 'left' || role === 'right' || role === 'unsplit') return role;
  return 'none';
}

function scoreSyncParseRoleEntry(entry) {
  var out = { role: 'none', status: 'none', pending: false, missing: false, effectiveRole: 'none' };
  if (entry === null || entry === undefined) return out;
  if (typeof entry === 'string') {
    out.role = scoreSyncNormalizeRole(entry);
    out.status = out.role === 'none' ? 'none' : 'ready';
    out.effectiveRole = out.role;
    return out;
  }
  if (typeof entry === 'object') {
    out.role = scoreSyncNormalizeRole(entry.role);
    var status = entry.status;
    if (status === 'missing' || entry.missing === true || entry.missing === 1 || entry.missing === '1') {
      out.status = 'missing';
      out.missing = true;
    } else if (status === 'pending' || entry.pending === true || entry.pending === 1 || entry.pending === '1') {
      out.status = 'pending';
      out.pending = true;
    } else if (out.role === 'none') {
      out.status = 'none';
    } else {
      out.status = 'ready';
    }
    out.effectiveRole = (out.status === 'ready' && out.role !== 'none') ? out.role : 'none';
    return out;
  }
  return out;
}

/*
 * 与 lom-snapshot.js 的 readClipNotes 保持同一规范化字段与默认值，
 * 生成的快照可直接交给 buildArrangementTargets（由宿主/测试调用）。
 */
function scoreSyncNormalizeNotes(notes) {
  // 全局函数/构造器在 Max 包脚本与 Node VM 中查找成本高，缓存为局部引用；
  // 单次遍历直接写索引，避免每字段调用跨作用域转换函数（25k 音符约 200k 次）。
  var isArr = Array.isArray;
  var isf = isFinite;
  var num = Number;
  if (!isArr(notes)) throw new Error('gateway.getNotes returned non-array');
  function toNum(v, fallback) {
    if (isArr(v)) v = v[0];
    var x = num(v);
    return isf(x) ? x : fallback;
  }
  function toMute(v) {
    if (isArr(v)) v = v[0];
    if (v === true || v === 'true') return 1;
    if (v === false || v === 'false') return 0;
    var x = num(v);
    return isf(x) ? (x ? 1 : 0) : 0;
  }
  var out = [];
  var k = 0;
  var nan = 0 / 0;
  for (var i = 0; i < notes.length; i++) {
    var n = notes[i];
    if (!n) continue;
    var muteRaw = n.mute !== undefined ? n.mute : n.muted;
    out[k++] = {
      note_id: (n.note_id !== undefined && n.note_id !== null) ? n.note_id : ((n.id !== undefined) ? n.id : i),
      pitch: toNum(n.pitch, nan),
      start_time: toNum(n.start_time !== undefined ? n.start_time : n.startTime, nan),
      duration: toNum(n.duration, nan),
      velocity: toNum(n.velocity, 100),
      mute: toMute(muteRaw),
      probability: n.probability !== undefined ? toNum(n.probability, 1) : 1,
      velocity_deviation: n.velocity_deviation !== undefined ? toNum(n.velocity_deviation, 0) : 0,
      release_velocity: n.release_velocity !== undefined ? toNum(n.release_velocity, 64) : 64,
    };
  }
  return out;
}

/*
 * 三份 notes 签名改为单趟增量散列（Max 9 / V8 支持 Float64Array）：
 *  - score / identity 用逐音符 64 位散列做交换律累加，保持“与音符顺序无关”；
 *  - state 按数组顺序折叠（含 note_id），保持“顺序/内部字段变化必触发快照刷新”。
 * 旧实现每条音符构造规范字符串、排序整份数组再拼接哈希，25k 音符编辑时约 196ms，
 * 且为三份签名各遍历/分配一次。这里一次遍历、零排序、零大字符串，语义等价：
 * 数值按 normalize 后的 Number 比较（-0 归一，NaN 作为一个稳定值），
 * 字段范围与 score / identity / state 的划分保持 v0.2 不变。
 */
function scoreSyncHex32(x) {
  var s = (x >>> 0).toString(16);
  while (s.length < 8) s = '0' + s;
  return s;
}

/*
 * 返回 { score, identity, state }。三份签名与旧版语义逐类对齐：
 *  score   : pitch/start_time/duration/velocity/mute，忽略顺序与 note_id/概率字段；
 *  identity: 再纳入 probability/velocity_deviation/release_velocity，仍忽略顺序与 note_id；
 *  state   : 全部规范化字段 + note_id + 顺序。
 * 内容等价判定不依赖具体摘要文本格式；导出单函数与 _readClipNotes 共用此实现。
 */
function scoreSyncSignNotes(notes) {
  // Max v8 的包脚本运行在全局上下文，反复查全局函数/全局 var 很慢；
  // 把哈希器与缓冲引用放到本次调用局部，热循环内只做局部变量访问。
  var imul = Math.imul;
  var FNV = 0x01000193;
  var f64 = new Float64Array(1);
  var u32 = new Uint32Array(f64.buffer);
  function mix(h, x) {
    return imul(h ^ (x | 0), FNV);
  }
  function hashNum(h, n) {
    if (n === 0) n = 0; // -0 与 0 等价
    if (n !== n) {
      h = mix(h, 0x7ff80000);
      return mix(h, 0);
    }
    f64[0] = n;
    h = mix(h, u32[0]);
    return mix(h, u32[1]);
  }
  function hashStr(h, s) {
    s = String(s);
    for (var i = 0; i < s.length; i++) h = mix(h, s.charCodeAt(i));
    return h;
  }
  function hashId(h, id) {
    if (id === null) return mix(h, 0x4e554c4c);
    var t = typeof id;
    if (t === 'number') return hashNum(mix(h, 0x4e554d), id);
    if (t === 'string') return hashStr(mix(h, 0x535452), id);
    if (t === 'boolean') return mix(h, id ? 0x545255 : 0x46414c);
    if (t === 'undefined') return mix(h, 0x554e4446);
    // 对象/函数 note_id 是罕见路径：保持旧状态签名以 JSON 表示判断等价性。
    return hashStr(mix(h, 0x4f424a), JSON.stringify(id));
  }
  var sA = 0x811c9dc5 | 0, sB = 0x9e3779b9 | 0;
  var iA = 0x2545f491 | 0, iB = 0x85ebca6b | 0;
  var tA = 0xc2b2ae35 | 0, tB = 0x27d4eb2f | 0;
  var a, b, n;
  var count = 0;
  if (notes && notes.length) {
    for (var k = 0; k < notes.length; k++) {
      n = notes[k];
      if (!n) continue;
      count++;
      // score：5 个字段
      a = 0x811c9dc5 | 0; b = 0x5381 | 0;
      a = hashNum(a, n.pitch); b = hashNum(b, n.pitch);
      a = hashNum(a, n.start_time); b = hashNum(b, n.start_time);
      a = hashNum(a, n.duration); b = hashNum(b, n.duration);
      a = hashNum(a, n.velocity); b = hashNum(b, n.velocity);
      a = mix(a, n.mute); b = mix(b, n.mute);
      sA = (sA + a) | 0; sB = (sB + b) | 0;
      // identity：score 的 5 字段 + 概率 3 字段
      a = 0x2545f491 | 0; b = 0x9e3779b9 | 0;
      a = hashNum(a, n.pitch); b = hashNum(b, n.pitch);
      a = hashNum(a, n.start_time); b = hashNum(b, n.start_time);
      a = hashNum(a, n.duration); b = hashNum(b, n.duration);
      a = hashNum(a, n.velocity); b = hashNum(b, n.velocity);
      a = mix(a, n.mute); b = mix(b, n.mute);
      a = hashNum(a, n.probability); b = hashNum(b, n.probability);
      a = hashNum(a, n.velocity_deviation); b = hashNum(b, n.velocity_deviation);
      a = hashNum(a, n.release_velocity); b = hashNum(b, n.release_velocity);
      iA = (iA + a) | 0; iB = (iB + b) | 0;
      // state：按顺序折叠全部字段与 note_id
      tA = hashId(tA, n.note_id); tB = hashId(tB, n.note_id);
      tA = hashNum(tA, n.pitch); tB = hashNum(tB, n.pitch);
      tA = hashNum(tA, n.start_time); tB = hashNum(tB, n.start_time);
      tA = hashNum(tA, n.duration); tB = hashNum(tB, n.duration);
      tA = hashNum(tA, n.velocity); tB = hashNum(tB, n.velocity);
      tA = hashNum(tA, n.probability); tB = hashNum(tB, n.probability);
      tA = hashNum(tA, n.velocity_deviation); tB = hashNum(tB, n.velocity_deviation);
      tA = hashNum(tA, n.release_velocity); tB = hashNum(tB, n.release_velocity);
      tA = mix(tA, n.mute); tB = mix(tB, n.mute);
    }
  }
  return {
    score: 's' + count + ':' + scoreSyncHex32(sA) + scoreSyncHex32(sB),
    identity: 'i' + count + ':' + scoreSyncHex32(iA) + scoreSyncHex32(iB),
    state: 'f' + count + ':' + scoreSyncHex32(tA) + scoreSyncHex32(tB),
  };
}

function scoreSyncExportSignNotes(notes) {
  // 导出函数可能被外部/测试用原始 note 对象调用：先按模块同一 normalize 口径补默认值、
  // 处理别名/数组/数值转换再签名；内部 _readClipNotes 已持有规范化数组，直接走 signNotes。
  if (!Array.isArray(notes)) return scoreSyncSignNotes([]);
  return scoreSyncSignNotes(scoreSyncNormalizeNotes(notes));
}
function scoreSyncNotesSig(notes) { return scoreSyncExportSignNotes(notes).score; }
function scoreSyncIdentityNotesSig(notes) { return scoreSyncExportSignNotes(notes).identity; }
function scoreSyncStateNotesSig(notes) { return scoreSyncExportSignNotes(notes).state; }

// ---------------------------------------------------------------------------
// v0.3 未改动快速比较：与 normalize 完全相同的字段口径，单趟逐项比较，无分配/无排序。
// 返回 true 表示与上次成功读取的规范化音符（含顺序、note_id）完全一致。
// ---------------------------------------------------------------------------

function scoreSyncNotesUnchanged(raw, prev) {
  // 全部转换内联并缓存内置函数引用：Max v8/VM 中全局查找相对昂贵，此函数每 300ms 处理整片段。
  var isArray = Array.isArray;
  if (!isArray(raw) || !isArray(prev)) return false;
  var isf = isFinite;
  var num = Number;
  var nan = 0 / 0;
  var j = 0;
  var plen = prev.length;
  var rlen = raw.length;
  for (var i = 0; i < rlen; i++) {
    var n = raw[i];
    if (!n) continue;
    if (j >= plen) return false;
    var p = prev[j];
    var nid = (n.note_id !== undefined && n.note_id !== null)
      ? n.note_id : (n.id !== undefined ? n.id : i);
    var pid = p.note_id;
    // 对象/函数型 note_id 可能被原地修改，引用相等不足以证明内容未变 → 走慢路径用状态签名核对。
    if (nid !== null && (typeof nid === 'object' || typeof nid === 'function')) return false;
    if (pid !== null && (typeof pid === 'object' || typeof pid === 'function')) return false;
    if (!(nid === pid || (nid !== nid && pid !== pid))) return false;

    var v = n.pitch;
    if (isArray(v)) v = v[0];
    var x = num(v);
    if (!isf(x)) x = nan;
    var y = p.pitch;
    if (!(x === y || (x !== x && y !== y))) return false;

    v = n.start_time !== undefined ? n.start_time : n.startTime;
    if (isArray(v)) v = v[0];
    x = num(v);
    if (!isf(x)) x = nan;
    y = p.start_time;
    if (!(x === y || (x !== x && y !== y))) return false;

    v = n.duration;
    if (isArray(v)) v = v[0];
    x = num(v);
    if (!isf(x)) x = nan;
    y = p.duration;
    if (!(x === y || (x !== x && y !== y))) return false;

    v = n.velocity;
    if (isArray(v)) v = v[0];
    x = num(v);
    if (!isf(x)) x = 100;
    y = p.velocity;
    if (!(x === y || (x !== x && y !== y))) return false;

    v = n.mute !== undefined ? n.mute : n.muted;
    if (isArray(v)) v = v[0];
    var m;
    if (v === true || v === 'true') m = 1;
    else if (v === false || v === 'false') m = 0;
    else {
      x = num(v);
      m = isf(x) ? (x ? 1 : 0) : 0;
    }
    if (m !== p.mute) return false;

    if (n.probability !== undefined) {
      v = n.probability;
      if (isArray(v)) v = v[0];
      x = num(v);
      if (!isf(x)) x = 1;
      y = p.probability;
      if (!(x === y || (x !== x && y !== y))) return false;
    } else if (p.probability !== 1) return false;

    if (n.velocity_deviation !== undefined) {
      v = n.velocity_deviation;
      if (isArray(v)) v = v[0];
      x = num(v);
      if (!isf(x)) x = 0;
      y = p.velocity_deviation;
      if (!(x === y || (x !== x && y !== y))) return false;
    } else if (p.velocity_deviation !== 0) return false;

    if (n.release_velocity !== undefined) {
      v = n.release_velocity;
      if (isArray(v)) v = v[0];
      x = num(v);
      if (!isf(x)) x = 64;
      y = p.release_velocity;
      if (!(x === y || (x !== x && y !== y))) return false;
    } else if (p.release_velocity !== 64) return false;

    j++;
  }
  return j === plen;
}

function scoreSyncClipMetaSig(meta) {
  return [meta.is_midi_clip, meta.muted, meta.start_time, meta.end_time,
    meta.start_marker, meta.end_marker, meta.looping, meta.loop_start, meta.loop_end].join('|');
}

function scoreSyncClipEligible(meta) {
  return meta.is_midi_clip === 1 && meta.muted === 0;
}

function scoreSyncResetClipNotes(clip) {
  clip.notes = [];
  clip.scoreNotesSig = '';
  clip.identityNotesSig = '';
  clip.stateNotesSig = '';
  clip.hadSuccess = false;
  clip.lastSuccessMs = 0;
}

function scoreSyncCommitClipMeta(clip, meta, metaSig) {
  var wasEligible = clip.eligible;
  clip.meta = meta;
  clip.metaSig = metaSig;
  clip.pendingMeta = null;
  clip.pendingMetaSig = '';
  clip.pendingMetaSinceMs = 0;
  clip.eligible = scoreSyncClipEligible(meta);
  if (clip.eligible) {
    if (!wasEligible) scoreSyncResetClipNotes(clip);
    clip.needsRead = true;
    clip.lastAttemptMs = 0;
    clip.lastError = null;
  } else {
    scoreSyncResetClipNotes(clip);
    clip.lastAttemptMs = 0;
    clip.needsRead = false;
    clip.lastError = null;
  }
}

function scoreSyncClipsResolved(track) {
  if (!track || !track.clips) return true;
  for (var i = 0; i < track.clips.length; i++) {
    var c = track.clips[i];
    if (c.needsRead || c.lastError) return false;
  }
  return true;
}

function scoreSyncClampNumber(v, fallback, min) {
  var n = Number(v);
  if (!isFinite(n)) return fallback;
  if (n < min) return min;
  return n;
}

function scoreSyncNoFlags() {
  return { changed: false, tracksChanged: false, identityChanged: false, stateChanged: false };
}

function ScoreSync(gateway, options) {
  if (!gateway) throw new Error('ScoreSync requires a read-only gateway');
  options = options || {};
  this.gateway = gateway;
  var o = {};
  var k;
  for (k in SCORE_SYNC_DEFAULTS) {
    if (Object.prototype.hasOwnProperty.call(SCORE_SYNC_DEFAULTS, k)) o[k] = SCORE_SYNC_DEFAULTS[k];
  }
  for (k in options) {
    if (Object.prototype.hasOwnProperty.call(options, k)) o[k] = options[k];
  }
  o.activePollMs = scoreSyncClampNumber(o.activePollMs, SCORE_SYNC_DEFAULTS.activePollMs, 1);
  o.normalPollMs = scoreSyncClampNumber(o.normalPollMs, SCORE_SYNC_DEFAULTS.normalPollMs, 1);
  o.retryMs = scoreSyncClampNumber(o.retryMs, SCORE_SYNC_DEFAULTS.retryMs, 0);
  o.metaDebounceMs = scoreSyncClampNumber(o.metaDebounceMs, SCORE_SYNC_DEFAULTS.metaDebounceMs, 0);
  var explicitBudget = o.maxNotesReadsPerRound;
  if (explicitBudget === null || explicitBudget === undefined || !isFinite(Number(explicitBudget))) {
    o.maxNotesReadsPerRound = null;
  } else {
    o.maxNotesReadsPerRound = Math.max(1, Math.floor(Number(explicitBudget)));
  }
  o.previewBeats = scoreSyncClampNumber(o.previewBeats, SCORE_SYNC_DEFAULTS.previewBeats, 0);
  o.pastBeats = scoreSyncClampNumber(o.pastBeats, SCORE_SYNC_DEFAULTS.pastBeats, 0);
  o.budgetMs = scoreSyncClampNumber(o.budgetMs, 0, 0);
  this.options = o;

  this.roles = options.roles !== undefined ? options.roles : {};
  this._candidateKeys = {};
  this._candidateRefreshKeys = {};
  this._trackCache = new Map();
  this._noteTexts = new Map();
  this._noteTextChars = 0;
  this._trackOrder = [];
  this._prevMetaSig = '';
  this._structureEpoch = 0;
  this._batch = null;
  this._batchSeq = 0;
  this._stateDirty = true;
  this._lastSyncAtMs = null;
  this._ewmaCallIntervalMs = 0;

  this.version = 0;
  this.snapshot = null;
  this.tracks = [];
  this.trackSnapshots = {};
  this._published = null;

  this.counters = {
    syncs: 0,
    metaReads: 0,
    notesReads: 0,
    notesFailed: 0,
    notesChanged: 0,
    publishes: 0,
    statePublishes: 0,
    tracksChanges: 0,
    identityChanges: 0,
    batchesStarted: 0,
    batchesCompleted: 0,
    batchesFailed: 0,
    batchesStale: 0,
    notesFastSkips: 0,
    notesParseSkips: 0,
    notesSlowReads: 0,
    signatureBuilds: 0,
  };
}

ScoreSync.prototype.setRoles = function (roles) {
  this.roles = roles || {};
};

/*
 * 一次性候选扫描：下一轮（可能跨多次 sync）对指定 track.key 的未参与、非弹奏 MIDI 轨
 * 读取 clips/notes，供外部身份层核对指纹。完整一轮无强制待读/错误后自动清空；
 * 模块不会自动重加，需要继续观察时由调用方重新设置。
 */
ScoreSync.prototype.setCandidateKeys = function (keys) {
  var map = {};
  if (typeof keys === 'string') {
    if (keys) map[keys] = true;
  } else if (Array.isArray(keys)) {
    for (var i = 0; i < keys.length; i++) {
      if (keys[i] !== null && keys[i] !== undefined && keys[i] !== '') map[String(keys[i])] = true;
    }
  } else if (keys && typeof keys === 'object') {
    for (var k in keys) {
      if (Object.prototype.hasOwnProperty.call(keys, k) && keys[k]) map[String(k)] = true;
    }
  }
  // 明确重新请求的键（此前未请求/已被自动清空）→ 下次扫描强制重读一次已缓存 eligible 片段
  var prev = this._candidateKeys || {};
  var oldRefresh = this._candidateRefreshKeys || {};
  var refresh = {};
  for (var rk in map) {
    if (!Object.prototype.hasOwnProperty.call(map, rk)) continue;
    if (!Object.prototype.hasOwnProperty.call(prev, rk) || oldRefresh[rk]) refresh[rk] = true;
  }
  this._candidateKeys = map;
  this._candidateRefreshKeys = refresh;
  return this;
};

ScoreSync.prototype.prepareCandidateScan = ScoreSync.prototype.setCandidateKeys;

ScoreSync.prototype.clearCandidateKeys = function () {
  this._candidateKeys = {};
  this._candidateRefreshKeys = {};
  return this;
};

ScoreSync.prototype.getTrackSnapshot = function (key) {
  if (key === null || key === undefined) return null;
  var k = String(key);
  if (Object.prototype.hasOwnProperty.call(this.trackSnapshots, k)) return this.trackSnapshots[k];
  return null;
};

ScoreSync.prototype._hasCandidateKeys = function () {
  for (var k in this._candidateKeys) {
    if (Object.prototype.hasOwnProperty.call(this._candidateKeys, k)) return true;
  }
  return false;
};

ScoreSync.prototype._roleFor = function (info, roles) {
  var entry;
  if (typeof roles === 'function') {
    entry = roles(info);
  } else if (roles && typeof roles === 'object') {
    if (info && info.key !== null && info.key !== undefined && Object.prototype.hasOwnProperty.call(roles, info.key)) {
      entry = roles[info.key];
    } else if (info && info.path && Object.prototype.hasOwnProperty.call(roles, info.path)) {
      entry = roles[info.path];
    }
  }
  return scoreSyncParseRoleEntry(entry);
};

ScoreSync.prototype._scanStructure = function (roles) {
  var gw = this.gateway;
  var counter = { reads: 0 };
  var t0 = Date.now();
  var result = { tracks: [], errors: [], metaReads: 0, ms: 0 };
  var ti;
  var ci;
  var pi;

  function finish() {
    result.metaReads = counter.reads;
    result.ms = Math.max(0, Date.now() - t0);
    return result;
  }

  var ownPath = '';
  try {
    counter.reads++;
    var op = gw.getOwnTrackPath();
    ownPath = (op === null || op === undefined) ? '' : String(op);
  } catch (e) {
    result.errors.push({ path: 'this_device canonical_parent', scope: 'own_track', error: scoreSyncErrorText(e) });
    return finish();
  }
  var ownId = null;
  if (ownPath) {
    try {
      counter.reads++;
      ownId = gw.getObjectId(ownPath);
    } catch (e2) {
      result.errors.push({ path: ownPath, scope: 'own_track', error: scoreSyncErrorText(e2) });
      return finish();
    }
  }
  var trackCount;
  try {
    counter.reads++;
    trackCount = Number(gw.getCount('live_set', 'tracks'));
  } catch (e3) {
    result.errors.push({ path: 'live_set', scope: 'tracks', error: scoreSyncErrorText(e3) });
    return finish();
  }
  if (!isFinite(trackCount) || trackCount < 0 || Math.floor(trackCount) !== trackCount) {
    result.errors.push({ path: 'live_set', scope: 'tracks', error: 'invalid track count: ' + String(trackCount) });
    return finish();
  }

  // 第一阶段：轨道身份/名称/MIDI 属性。非参与轨到此为止，不枚举 clips。
  var rawTracks = [];
  var anyMidiInput = false;
  for (ti = 0; ti < trackCount; ti++) {
    var tpath = 'live_set tracks ' + ti;
    var raw = { path: tpath, index: ti, id: null, name: '', hasMidiInput: 0 };
    try {
      counter.reads++;
      raw.id = gw.getObjectId(tpath);
      counter.reads++;
      var nm = gw.getString(tpath, 'name');
      raw.name = (nm === null || nm === undefined) ? '' : String(nm);
      counter.reads++;
      raw.hasMidiInput = scoreSyncToBoolNumber(gw.getNumber(tpath, 'has_midi_input'));
    } catch (e4) {
      result.errors.push({
        path: tpath, scope: 'track', trackIndex: ti,
        trackKey: (raw.id !== null && raw.id !== undefined) ? String(raw.id) : undefined,
        error: scoreSyncErrorText(e4),
      });
      return finish();
    }
    if (raw.hasMidiInput) anyMidiInput = true;
    rawTracks.push(raw);
  }
  var assumeAllMidi = this.options.assumeAllMidiWhenNoneReported !== false && !anyMidiInput;
  var candidateKeys = this._candidateKeys || {};

  for (var r = 0; r < rawTracks.length; r++) {
    var rt = rawTracks[r];
    var key = scoreSyncKeyFromId(rt.id, rt.path);
    var isMidi = rt.hasMidiInput ? true : assumeAllMidi;
    var isPlaying = false;
    if (ownPath && rt.path === ownPath) isPlaying = true;
    else if (ownId !== null && ownId !== undefined && rt.id !== null && rt.id !== undefined && String(ownId) === String(rt.id)) isPlaying = true;
    var roleInfo = this._roleFor({ key: key, path: rt.path, index: rt.index, name: rt.name }, roles);
    var active = isMidi && !isPlaying && roleInfo.status === 'ready' && roleInfo.effectiveRole !== 'none';
    var candidate = false;
    if (!active && isMidi && !isPlaying && Object.prototype.hasOwnProperty.call(candidateKeys, key) && candidateKeys[key]) {
      candidate = true;
    }
    var obs = {
      key: key, path: rt.path, index: rt.index, name: rt.name, hasMidiInput: rt.hasMidiInput,
      isMidiTrack: isMidi, isPlayingTrack: isPlaying,
      declaredRole: roleInfo.role, roleStatus: roleInfo.status, pending: roleInfo.pending, missing: roleInfo.missing,
      effectiveRole: active ? roleInfo.effectiveRole : 'none',
      active: active, candidate: candidate, clips: [],
    };
    if (active || candidate) {
      var clipCount;
      try {
        counter.reads++;
        clipCount = Number(gw.getCount(rt.path, 'arrangement_clips'));
      } catch (e5) {
        result.errors.push({
          path: rt.path, scope: 'arrangement_clips', trackIndex: rt.index, trackKey: key, trackName: rt.name,
          error: scoreSyncErrorText(e5),
        });
        return finish();
      }
      if (!isFinite(clipCount) || clipCount < 0 || Math.floor(clipCount) !== clipCount) {
        result.errors.push({
          path: rt.path, scope: 'arrangement_clips', trackIndex: rt.index, trackKey: key, trackName: rt.name,
          error: 'invalid clip count: ' + String(clipCount),
        });
        return finish();
      }
      var clipProps = ['is_midi_clip', 'muted', 'start_time', 'end_time', 'start_marker', 'end_marker', 'looping', 'loop_start', 'loop_end'];
      for (ci = 0; ci < clipCount; ci++) {
        var cpath = rt.path + ' arrangement_clips ' + ci;
        var cid = null;
        var vals = [];
        try {
          counter.reads++;
          cid = gw.getObjectId(cpath);
          for (pi = 0; pi < clipProps.length; pi++) {
            counter.reads++;
            vals.push(gw.getNumber(cpath, clipProps[pi]));
          }
        } catch (e6) {
          result.errors.push({
            path: cpath, scope: 'clip', trackIndex: rt.index, trackKey: key, trackName: rt.name,
            clipIndex: ci, clipKey: (cid !== null && cid !== undefined) ? String(cid) : cpath,
            error: scoreSyncErrorText(e6),
          });
          return finish();
        }
        var clipKey = scoreSyncKeyFromId(cid, cpath);
        var meta = {
          is_midi_clip: scoreSyncToBoolNumber(vals[0]),
          muted: scoreSyncToBoolNumber(vals[1]),
          start_time: scoreSyncToFiniteNumber(vals[2], 0),
          end_time: scoreSyncToFiniteNumber(vals[3], 0),
          start_marker: scoreSyncToFiniteNumber(vals[4], 0),
          end_marker: scoreSyncToFiniteNumber(vals[5], 0),
          looping: scoreSyncToBoolNumber(vals[6]),
          loop_start: scoreSyncToFiniteNumber(vals[7], 0),
          loop_end: scoreSyncToFiniteNumber(vals[8], 0),
        };
        obs.clips.push({
          key: clipKey, index: ci, path: cpath,
          meta: meta, metaSig: scoreSyncClipMetaSig(meta),
        });
      }
    }
    result.tracks.push(obs);
  }
  return finish();
};

ScoreSync.prototype._commitStructure = function (scan, now, callStats) {
  var observed = scan.tracks;
  var debounce = this.options.metaDebounceMs;
  var nextMap = new Map();
  var order = [];
  var i;
  var j;
  for (i = 0; i < observed.length; i++) {
    var obs = observed[i];
    var prevTrack = this._trackCache.get(obs.key);
    var track = prevTrack || { key: obs.key, clips: [], clipMap: new Map() };
    track.index = obs.index;
    track.path = obs.path;
    track.name = obs.name;
    track.hasMidiInput = obs.hasMidiInput;
    track.isMidiTrack = obs.isMidiTrack;
    track.isPlayingTrack = obs.isPlayingTrack;
    track.declaredRole = obs.declaredRole;
    track.roleStatus = obs.roleStatus;
    track.pending = obs.pending;
    track.missing = obs.missing;
    track.effectiveRole = obs.effectiveRole;
    track.active = obs.active;
    track.candidate = obs.candidate;

    // clipState: active 参与读谱；candidate 一次性候选扫描；retained 候选键消费后冻结证据；
    // none 真正失活/未参与（清空 clips）。
    var prevState = prevTrack ? prevTrack.clipState : 'none';
    var newState;
    if (obs.active) newState = 'active';
    else if (obs.candidate) newState = 'candidate';
    else if ((prevState === 'candidate' || prevState === 'retained')
      && obs.isMidiTrack && !obs.isPlayingTrack && prevTrack && scoreSyncClipsResolved(prevTrack)) {
      newState = 'retained';
    } else {
      newState = 'none';
    }
    track.clipState = newState;
    if (newState === 'none') {
      track.clips = [];
      track.clipMap = new Map();
    } else if (newState === 'retained') {
      // 冻结已读取的候选 clips/notes 证据：不读、不轮询；只清除未提交的去抖暂存
      var keptClips = prevTrack.clips;
      for (j = 0; j < keptClips.length; j++) {
        var kc = keptClips[j];
        if (kc.pendingMetaSig) {
          kc.pendingMeta = null;
          kc.pendingMetaSig = '';
          kc.pendingMetaSinceMs = 0;
        }
      }
      track.clips = keptClips;
      track.clipMap = prevTrack.clipMap;
    } else {
      var oldClipMap = prevTrack ? prevTrack.clipMap : null;
      var newClips = [];
      var newClipMap = new Map();
      var refreshKey = newState === 'candidate' && this._candidateRefreshKeys
        && this._candidateRefreshKeys[obs.key];
      var forceRefresh = newState === 'candidate' && (prevState === 'retained' || !!refreshKey);
      for (j = 0; j < obs.clips.length; j++) {
        var oc = obs.clips[j];
        var oldClip = oldClipMap ? oldClipMap.get(oc.key) : null;
        var clip;
        if (oldClip) {
          clip = oldClip;
          clip.index = oc.index;
          clip.path = oc.path;
          if (oc.metaSig === clip.metaSig) {
            // 观察值与已提交值一致：撤回未稳定变化
            clip.pendingMeta = null;
            clip.pendingMetaSig = '';
            clip.pendingMetaSinceMs = 0;
          } else if (clip.pendingMetaSig && oc.metaSig === clip.pendingMetaSig) {
            if ((now - clip.pendingMetaSinceMs) >= debounce) {
              scoreSyncCommitClipMeta(clip, oc.meta, oc.metaSig);
            }
          } else {
            // 新的未稳定元数据（连续拖动会重置稳定计时）
            clip.pendingMeta = oc.meta;
            clip.pendingMetaSig = oc.metaSig;
            clip.pendingMetaSinceMs = now;
            if (debounce <= 0) {
              scoreSyncCommitClipMeta(clip, oc.meta, oc.metaSig);
            }
          }
        } else {
          // 新建片段 / 新激活（重新参与）轨的片段：立即提交并读取
          clip = {
            key: oc.key, index: oc.index, path: oc.path,
            meta: oc.meta, metaSig: oc.metaSig,
            eligible: scoreSyncClipEligible(oc.meta),
            pendingMeta: null, pendingMetaSig: '', pendingMetaSinceMs: 0,
            notes: [], scoreNotesSig: '', identityNotesSig: '', stateNotesSig: '',
            hadSuccess: false, needsRead: false, lastAttemptMs: 0, lastSuccessMs: 0, lastError: null,
          };
          if (clip.eligible) clip.needsRead = true;
        }
        newClips.push(clip);
        newClipMap.set(clip.key, clip);
      }
      if (refreshKey) delete this._candidateRefreshKeys[obs.key];
      if (forceRefresh) {
        // 重新明确请求候选扫描（或从冻结证据恢复扫描）：已缓存 eligible 片段强制重读一次
        for (j = 0; j < newClips.length; j++) {
          var fc = newClips[j];
          if (fc.eligible && !fc.pendingMetaSig) {
            fc.needsRead = true;
            fc.lastAttemptMs = 0;
            fc.lastError = null;
          }
        }
      }
      if (newState === 'active' && prevState === 'retained') {
        // 绑定角色直接复用冻结证据：视为此刻刚核对过，下一次轮询从绑定时刻起算
        for (j = 0; j < newClips.length; j++) {
          var ac = newClips[j];
          if (ac.eligible && !ac.needsRead) ac.lastSuccessMs = now;
        }
      }
      track.clips = newClips;
      track.clipMap = newClipMap;
    }
    nextMap.set(track.key, track);
    order.push(track.key);
  }
  this._trackCache = nextMap;
  this._trackOrder = order;

  // 已提交结构签名（不含 pendingMeta 与 notes 内容；notes 变化由 _readClipNotes 标脏）
  var metaParts = [];
  for (i = 0; i < order.length; i++) {
    var t = nextMap.get(order[i]);
    var evidenceFlag = (t.clipState === 'candidate' || t.clipState === 'retained') ? 1 : 0;
    metaParts.push(['T', t.key, t.index, t.path, t.name, t.hasMidiInput, t.isMidiTrack ? 1 : 0,
      t.isPlayingTrack ? 1 : 0, t.declaredRole, t.roleStatus, t.pending ? 1 : 0,
      t.missing ? 1 : 0, t.effectiveRole, t.active ? 1 : 0, evidenceFlag]);
    for (j = 0; j < t.clips.length; j++) {
      var c = t.clips[j];
      metaParts.push(['C', c.key, c.index, c.path, c.metaSig, c.eligible ? 1 : 0]);
    }
  }
  var metaSig = JSON.stringify(metaParts);
  if (metaSig !== this._prevMetaSig) {
    this._prevMetaSig = metaSig;
    this._structureEpoch++;
    this._stateDirty = true;
    if (this._batch && this._batch.epoch !== this._structureEpoch) {
      this._closeBatch('stale', now, callStats);
    }
  }
};

ScoreSync.prototype._clipPriority = function (env) {
  env = env || {};
  var playing = env.playing === true || env.playing === 1 || env.playing === '1';
  var explicit = {};
  var explicitCount = 0;
  function addList(list) {
    if (!list) return;
    var s;
    if (Array.isArray(list)) {
      for (var j = 0; j < list.length; j++) {
        s = String(list[j]);
        if (!explicit[s]) {
          explicit[s] = true;
          explicitCount++;
        }
      }
    } else if (typeof list === 'object') {
      for (var k in list) {
        if (Object.prototype.hasOwnProperty.call(list, k) && list[k]) {
          s = String(k);
          if (!explicit[s]) {
            explicit[s] = true;
            explicitCount++;
          }
        }
      }
    }
  }
  addList(env.activeClipKeys);
  addList(env.visibleClipKeys);
  var hasBeat = env.currentBeat !== undefined && env.currentBeat !== null && isFinite(Number(env.currentBeat));
  var preview = (env.previewBeats !== undefined && env.previewBeats !== null && isFinite(Number(env.previewBeats)))
    ? Number(env.previewBeats) : this.options.previewBeats;
  var behind = (env.pastBeats !== undefined && env.pastBeats !== null && isFinite(Number(env.pastBeats)))
    ? Number(env.pastBeats) : this.options.pastBeats;
  if (preview < 0) preview = this.options.previewBeats;
  if (behind < 0) behind = this.options.pastBeats;
  var windowStart = 0;
  var windowEnd = 0;
  if (hasBeat) {
    windowStart = Number(env.currentBeat) - behind;
    windowEnd = Number(env.currentBeat) + preview;
  }
  // 播放中却未给位置/显式 key 时，无法区分可见性：所有参与片段按活跃节奏核对
  var assumeAll = playing && !hasBeat && explicitCount === 0;
  return {
    playing: playing,
    isActive: function (clip) {
      if (!playing) return false;
      if (assumeAll) return true;
      if (explicit[clip.key] || explicit[clip.path]) return true;
      if (hasBeat) {
        var s = clip.meta.start_time;
        var e = clip.meta.end_time;
        if (isFinite(s) && isFinite(e) && e > s && s < windowEnd && e > windowStart) return true;
      }
      return false;
    },
  };
};

ScoreSync.prototype._pendingState = function (now, priority) {
  var tasks = [];
  var forcedPendingKeys = [];
  var pollDueKeys = [];
  var eligibleCount = 0;
  var nextDueAt = 0;
  var seq = 0;
  for (var ti = 0; ti < this._trackOrder.length; ti++) {
    var track = this._trackCache.get(this._trackOrder[ti]);
    if (!track || (!track.active && !track.candidate)) continue;
    for (var ci = 0; ci < track.clips.length; ci++) {
      var clip = track.clips[ci];
      if (!clip.eligible) continue;
      eligibleCount++;
      var active = priority.isActive(clip);
      var interval = active ? this.options.activePollMs : this.options.normalPollMs;
      var watch = active && this.gateway.noteWatch && this.gateway.noteWatch(clip.path, clip.key);
      if (watch) interval = watch.dirty ? 0 : Math.min(1200, this.options.normalPollMs);
      var elapsed = now - clip.lastSuccessMs;
      var due = false;
      var forced = false;
      if (clip.needsRead) {
        forced = true;
        forcedPendingKeys.push(clip.key);
        // lastError 存在表示上次尝试失败（即使失败发生在 now=0），需等退避窗口
        if (clip.lastAttemptMs === 0 && !clip.lastError) due = true;
        else if ((now - clip.lastAttemptMs) >= this.options.retryMs) due = true;
      } else if (!clip.pendingMetaSig && elapsed >= interval) {
        // 元数据未稳定的片段暂停普通轮询；普通到期不进入强制待读
        due = true;
        pollDueKeys.push(clip.key);
      }
      if (!clip.needsRead) {
        if (clip.pendingMetaSig) {
          // 元数据待提交：在去抖到期时唤醒一次，避免被排除出 nextDueAt 后等下一整轮。
          var metaDueAt = clip.pendingMetaSinceMs + this.options.metaDebounceMs;
          if (nextDueAt === 0 || metaDueAt < nextDueAt) nextDueAt = metaDueAt;
        } else if (!due) {
          var dueAt = clip.lastSuccessMs + interval;
          if (nextDueAt === 0 || dueAt < nextDueAt) nextDueAt = dueAt;
        }
      }
      if (due) {
        tasks.push({
          clip: clip, track: track, active: active, forced: forced,
          lastSuccessMs: clip.lastSuccessMs, seq: seq,
        });
      }
      seq++;
    }
  }
  tasks.sort(function (a, b) {
    if (a.forced !== b.forced) return a.forced ? -1 : 1;
    // 非强制任务按绝对未读时长（lastSuccess 越旧越先）排序，而不是按轮询周期
    // 归一化后的比例：饱和时活跃片段的相对超期涨得更快，会永久压住普通片段。
    // 同未读时长才偏向活跃片段，再按遍历顺序稳定排序。
    if (!a.forced && a.lastSuccessMs !== b.lastSuccessMs) return a.lastSuccessMs - b.lastSuccessMs;
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.lastSuccessMs !== b.lastSuccessMs) return a.lastSuccessMs - b.lastSuccessMs;
    return a.seq - b.seq;
  });
  return {
    tasks: tasks,
    forcedPendingKeys: forcedPendingKeys,
    pollDueKeys: pollDueKeys,
    eligibleCount: eligibleCount,
    nextDueAt: nextDueAt,
  };
};

ScoreSync.prototype._computeBudget = function (env, eligibleCount, callStats) {
  var explicit = this.options.maxNotesReadsPerRound;
  if (explicit !== null && explicit !== undefined) {
    callStats.budget = explicit;
    callStats.cadenceMs = 0;
    return explicit;
  }
  var cadence = this._ewmaCallIntervalMs > 0 ? this._ewmaCallIntervalMs : SCORE_SYNC_DEFAULT_CADENCE_MS;
  if (env && env.callIntervalMs !== undefined && env.callIntervalMs !== null
      && isFinite(Number(env.callIntervalMs)) && Number(env.callIntervalMs) > 0) {
    cadence = Number(env.callIntervalMs);
  }
  var activePoll = this.options.activePollMs;
  var callsInWindow = activePoll / cadence;
  if (!(callsInWindow >= 1)) callsInWindow = 1;
  var target = Math.ceil(eligibleCount / callsInWindow);
  if (!isFinite(target) || target < SCORE_SYNC_MIN_BUDGET) target = SCORE_SYNC_MIN_BUDGET;
  if (target > SCORE_SYNC_MAX_BUDGET) target = SCORE_SYNC_MAX_BUDGET;
  callStats.budget = target;
  callStats.cadenceMs = cadence;
  return target;
};

ScoreSync.prototype._openBatch = function (now) {
  this._batch = { id: ++this._batchSeq, startedAt: now, epoch: this._structureEpoch };
  this.counters.batchesStarted++;
  return this._batch;
};

ScoreSync.prototype._closeBatch = function (outcome, now, callStats) {
  var b = this._batch;
  if (!b) return false;
  this._batch = null;
  if (callStats) {
    callStats.batchId = b.id;
    callStats.batchMs = Math.max(0, now - b.startedAt);
    if (outcome === 'completed') callStats.batchCompleted = true;
    else if (outcome === 'failed') callStats.batchFailed = true;
    else if (outcome === 'stale') callStats.batchStale = true;
  }
  if (outcome === 'completed') this.counters.batchesCompleted++;
  else if (outcome === 'failed') this.counters.batchesFailed++;
  else if (outcome === 'stale') this.counters.batchesStale++;
  return true;
};

ScoreSync.prototype._fillBatchStats = function (callStats, now) {
  if (this._batch) {
    callStats.batchId = this._batch.id;
    callStats.batchMs = Math.max(0, now - this._batch.startedAt);
  }
};

// 仅保存原文和轻量令牌，不引用已移除的轨道、音符或 LiveAPI 对象。
// 最多 64 份、12 Mi 个 UTF-16 码元。超大结果及非字符串走逐项比较。
ScoreSync.prototype._rememberNoteText = function (clip, text) {
  var maxChars = 12 * 1024 * 1024;
  var cache = this._noteTexts;
  if (cache.has(clip.textToken)) {
    this._noteTextChars -= cache.get(clip.textToken).length;
    cache.delete(clip.textToken);
  }
  if (!text || text.length > maxChars) return;
  while (cache.size >= 64 || this._noteTextChars + text.length > maxChars) {
    var first = cache.keys().next().value;
    this._noteTextChars -= cache.get(first).length;
    cache.delete(first);
  }
  if (!clip.textToken) clip.textToken = {};
  cache.set(clip.textToken, text);
  this._noteTextChars += text.length;
};

ScoreSync.prototype._readClipNotes = function (task, now, callStats) {
  var clip = task.clip;
  var track = task.track;
  var started = Date.now();
  callStats.notesReads++;
  if (task.forced) callStats.forcedReads++;
  else callStats.pollReads++;
  this.counters.notesReads++;
  var err = null;
  try {
    var memo = { previous: this._noteTexts.get(clip.textToken), notes: clip.hadSuccess ? clip.notes : null };
    var raw = this.gateway.getNotes(clip.path, memo);
    var unchanged = memo.hit || (clip.hadSuccess && scoreSyncNotesUnchanged(raw, clip.notes));
    if (memo.hit) this.counters.notesParseSkips++;
    if (unchanged) {
      // 快速路径：内容与上次完全相同（包括“新数组、相同内容”）。跳过规范化、排序与序列化。
      // 保留上次的规范化数组/签名作为快照数据（内容等价），不置 _stateDirty。
      callStats.notesFastSkips++;
      this.counters.notesFastSkips++;
    } else {
      // 慢路径：任意字段、note_id 或顺序变化，或首次读取。按原 v0.2 语义规范化并重算三份签名。
      var normalized = scoreSyncNormalizeNotes(raw);
      // 三份签名单趟计算，避免同一片段依次排序/序列化三次。
      var sigs = scoreSyncSignNotes(normalized);
      var sSig = sigs.score;
      var iSig = sigs.identity;
      var stSig = sigs.state;
      callStats.signatureBuilds += 3;
      this.counters.signatureBuilds += 3;
      var changed = !clip.hadSuccess || sSig !== clip.scoreNotesSig
        || iSig !== clip.identityNotesSig || stSig !== clip.stateNotesSig;
      if (changed) {
        callStats.notesChanged++;
        this.counters.notesChanged++;
      }
      clip.notes = normalized;
      clip.scoreNotesSig = sSig;
      clip.identityNotesSig = iSig;
      clip.stateNotesSig = stSig;
      callStats.notesSlowReads++;
      this.counters.notesSlowReads++;
      if (changed) this._stateDirty = true;
    }
    // 完整解析和签名都成功后才能提交，失败重试绝不拿坏 JSON 命中。
    this._rememberNoteText(clip, memo.text);
    clip.hadSuccess = true;
    clip.needsRead = false;
    clip.lastAttemptMs = now;
    clip.lastSuccessMs = now;
    clip.lastError = null;
  } catch (e) {
    err = {
      path: clip.path, scope: 'notes', trackIndex: track.index, trackKey: track.key,
      trackName: track.name, clipIndex: clip.index, clipKey: clip.key,
      error: scoreSyncErrorText(e),
    };
    clip.needsRead = true;
    clip.lastAttemptMs = now;
    clip.lastError = err;
    callStats.notesFailed++;
    this.counters.notesFailed++;
  }
  var ms = Math.max(0, Date.now() - started);
  callStats.notesMs += ms;
  if (ms > callStats.slowestNotesReadMs) callStats.slowestNotesReadMs = ms;
  return err;
};

ScoreSync.prototype._collectClipErrors = function () {
  var out = [];
  for (var ti = 0; ti < this._trackOrder.length; ti++) {
    var track = this._trackCache.get(this._trackOrder[ti]);
    if (!track) continue;
    for (var ci = 0; ci < track.clips.length; ci++) {
      var clip = track.clips[ci];
      if (clip.lastError) out.push(clip.lastError);
    }
  }
  return out;
};

// ---------- 三份签名 + 完整状态签名 ----------

ScoreSync.prototype._scoreDescriptor = function () {
  var parts = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    if (!t || !t.active) continue;
    var clipParts = [];
    for (var j = 0; j < t.clips.length; j++) {
      var c = t.clips[j];
      if (!c.eligible) continue;
      clipParts.push(JSON.stringify([c.key, c.metaSig, c.scoreNotesSig, c.hadSuccess ? 1 : 0]));
    }
    clipParts.sort();
    parts.push(JSON.stringify([t.key, t.effectiveRole, clipParts]));
  }
  parts.sort();
  return 'score:' + parts.join('|');
};

ScoreSync.prototype._identityDescriptor = function () {
  var tracks = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    var clipParts = [];
    if (t.clipState === 'active' || t.clipState === 'candidate' || t.clipState === 'retained') {
      for (var j = 0; j < t.clips.length; j++) {
        var c = t.clips[j];
        var m = c.meta;
        clipParts.push(JSON.stringify([
          m.is_midi_clip, m.muted, m.start_time, m.end_time,
          m.start_marker, m.end_marker, m.looping, m.loop_start, m.loop_end,
          c.identityNotesSig, c.hadSuccess ? 1 : 0,
        ]));
      }
      clipParts.sort();
    }
    tracks.push(JSON.stringify([
      t.key, t.declaredRole, t.roleStatus, t.pending ? 1 : 0, t.missing ? 1 : 0,
      t.effectiveRole, t.isPlayingTrack ? 1 : 0, t.isMidiTrack ? 1 : 0, clipParts,
    ]));
  }
  tracks.sort();
  return 'identity:' + tracks.join('|');
};

ScoreSync.prototype._stateDescriptor = function () {
  var tracks = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    var clips = [];
    for (var j = 0; j < t.clips.length; j++) {
      var c = t.clips[j];
      clips.push([c.key, c.metaSig, c.stateNotesSig, c.eligible ? 1 : 0, c.hadSuccess ? 1 : 0]);
    }
    tracks.push([
      t.key, t.index, t.name, t.declaredRole, t.effectiveRole, t.roleStatus,
      t.pending ? 1 : 0, t.missing ? 1 : 0, t.isPlayingTrack ? 1 : 0,
      t.isMidiTrack ? 1 : 0, t.hasMidiInput ? 1 : 0, clips,
    ]);
  }
  return 'state:' + JSON.stringify(tracks);
};

ScoreSync.prototype._buildSnapshot = function () {
  var tracks = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    var st = {
      key: t.key, index: t.index, name: t.name, role: t.effectiveRole,
      isPlayingTrack: !!t.isPlayingTrack, clips: [],
    };
    for (var j = 0; j < t.clips.length; j++) {
      var c = t.clips[j];
      var m = c.meta;
      st.clips.push({
        key: c.key,
        is_midi_clip: m.is_midi_clip, muted: m.muted,
        start_time: m.start_time, end_time: m.end_time,
        start_marker: m.start_marker, end_marker: m.end_marker,
        looping: m.looping, loop_start: m.loop_start, loop_end: m.loop_end,
        notes: c.eligible ? c.notes : [],
      });
    }
    // 身份指纹缓存键：仅由 fingerprintTrack 真正读取的 MIDI clip 元数据与身份音符内容
    // 决定（与轨名/轨序/clip key/note_id/顺序无关），供 settings-state 在未变轨上跳过重算。
    var fpParts = [];
    for (var fj = 0; fj < t.clips.length; fj++) {
      var fc = t.clips[fj];
      var fm = fc.meta;
      var fmidi = fm.is_midi_clip === 1 || fm.is_midi_clip === true || fm.is_midi_clip === '1';
      if (!fmidi) continue;
      fpParts.push(fc.metaSig + '|' + (fc.eligible ? fc.identityNotesSig : '') + '|' + (fc.hadSuccess ? 1 : 0));
    }
    fpParts.sort();
    try {
      Object.defineProperty(st, '_fpKey', {
        value: fpParts.join('\n'), enumerable: false, configurable: true,
      });
      Object.defineProperty(st, '_snapshotImmutable', {
        value: true, enumerable: false, configurable: true,
      });
    } catch (e) {
      st._fpKey = fpParts.join('\n');
      st._snapshotImmutable = true;
    }
    tracks.push(st);
  }
  return { tracks: tracks, readErrors: [], complete: true };
};

ScoreSync.prototype._buildTrackList = function () {
  var out = [];
  for (var i = 0; i < this._trackOrder.length; i++) {
    var t = this._trackCache.get(this._trackOrder[i]);
    if (!t.isMidiTrack) continue;
    var midiClips = 0;
    for (var j = 0; j < t.clips.length; j++) {
      var m = t.clips[j].meta;
      if (m.is_midi_clip === 1 && m.muted === 0) midiClips++;
    }
    out.push({
      key: t.key, index: t.index, name: t.name,
      role: t.declaredRole, effectiveRole: t.effectiveRole, roleStatus: t.roleStatus,
      pending: !!t.pending, missing: !!t.missing,
      isPlayingTrack: !!t.isPlayingTrack, hasMidiInput: t.hasMidiInput ? true : false,
      clips: t.clips.length, midiClips: midiClips,
    });
  }
  return out;
};

ScoreSync.prototype._maybePublish = function (callStats) {
  if (this._published && !this._stateDirty) return scoreSyncNoFlags();
  var first = !this._published;
  var scoreSig = this._scoreDescriptor();
  var tracksList = this._buildTrackList();
  var tracksSig = JSON.stringify(tracksList);
  var identitySig = this._identityDescriptor();
  var stateSig = this._stateDescriptor();

  var scoreChanged = first || scoreSig !== this._published.scoreSig;
  var tracksChanged = first || tracksSig !== this._published.tracksSig;
  var identityChanged = first || identitySig !== this._published.identitySig;
  var stateChanged = first || scoreChanged || tracksChanged || identityChanged
    || stateSig !== this._published.stateSig;

  if (!stateChanged) {
    this._stateDirty = false;
    return scoreSyncNoFlags();
  }

  var snapshot = this._buildSnapshot();
  var trackSnapshots = {};
  for (var i = 0; i < snapshot.tracks.length; i++) {
    trackSnapshots[snapshot.tracks[i].key] = snapshot.tracks[i];
  }
  this.snapshot = snapshot;
  this.tracks = tracksList;
  this.trackSnapshots = trackSnapshots;
  if (scoreChanged) {
    this.version++;
    callStats.publishes = 1;
    this.counters.publishes++;
  }
  if (tracksChanged) this.counters.tracksChanges++;
  if (identityChanged) this.counters.identityChanges++;
  callStats.statePublishes = 1;
  this.counters.statePublishes++;
  this._published = {
    version: this.version,
    snapshot: snapshot,
    tracks: tracksList,
    trackSnapshots: trackSnapshots,
    scoreSig: scoreSig,
    tracksSig: tracksSig,
    identitySig: identitySig,
    stateSig: stateSig,
  };
  this._stateDirty = false;
  return {
    changed: scoreChanged,
    tracksChanged: tracksChanged,
    identityChanged: identityChanged,
    stateChanged: true,
  };
};

ScoreSync.prototype._cumulative = function () {
  var c = {};
  for (var k in this.counters) {
    if (Object.prototype.hasOwnProperty.call(this.counters, k)) c[k] = this.counters[k];
  }
  return c;
};

ScoreSync.prototype._finishStats = function (callStats, syncStarted, now) {
  this._fillBatchStats(callStats, now);
  callStats.durationMs = Math.max(0, Date.now() - syncStarted);
  callStats.cumulative = this._cumulative();
  return callStats;
};

ScoreSync.prototype._result = function (complete, flags, readErrors, stats, busies) {
  return {
    complete: complete,
    changed: !!flags.changed,
    version: this.version,
    snapshot: this.snapshot,
    tracks: this.tracks,
    trackSnapshots: this.trackSnapshots,
    tracksChanged: !!flags.tracksChanged,
    identityChanged: !!flags.identityChanged,
    stateChanged: !!flags.stateChanged,
    readErrors: readErrors || [],
    stats: stats,
    busies: busies || [],
  };
};

ScoreSync.prototype.sync = function (now, env) {
  if (now === null || now === undefined) now = Date.now();
  now = Number(now);
  if (!isFinite(now)) now = Date.now();
  env = env || {};
  var syncStarted = Date.now();
  this.counters.syncs++;

  // 调用节奏估计：优先 env.callIntervalMs；否则最近 sync 间隔滑动平均
  if (this._lastSyncAtMs !== null) {
    var dt = now - this._lastSyncAtMs;
    if (dt > 0 && dt <= 60000) {
      if (this._ewmaCallIntervalMs > 0) this._ewmaCallIntervalMs = this._ewmaCallIntervalMs * 0.5 + dt * 0.5;
      else this._ewmaCallIntervalMs = dt;
    }
  }
  this._lastSyncAtMs = now;

  var callStats = {
    metaReads: 0, notesReads: 0, notesFailed: 0, notesChanged: 0,
    notesFastSkips: 0, notesSlowReads: 0, signatureBuilds: 0, budgetExhausted: false,
    forcedReads: 0, pollReads: 0,
    clipsEligible: 0, clipsPending: 0, pollsPending: 0,
    nextDueAt: 0,
    budget: 0, cadenceMs: 0,
    publishes: 0, statePublishes: 0,
    metaMs: 0, notesMs: 0, slowestNotesReadMs: 0, durationMs: 0,
    batchId: 0, batchMs: 0, batchCompleted: false, batchFailed: false, batchStale: false,
    candidatesConsumed: 0,
  };
  var roles = env.roles !== undefined ? env.roles : this.roles;
  var scan = this._scanStructure(roles);
  callStats.metaReads = scan.metaReads;
  callStats.metaMs = scan.ms;
  this.counters.metaReads += scan.metaReads;
  var priority = this._clipPriority(env);

  if (scan.errors.length) {
    if (this._batch) this._closeBatch('failed', now, callStats);
    var stateErr = this._pendingState(now, priority);
    callStats.clipsEligible = stateErr.eligibleCount;
    callStats.clipsPending = stateErr.forcedPendingKeys.length;
    callStats.pollsPending = stateErr.pollDueKeys.length;
    callStats.nextDueAt = stateErr.nextDueAt;
    var errList = scan.errors.concat(this._collectClipErrors());
    this._finishStats(callStats, syncStarted, now);
    return this._result(false, scoreSyncNoFlags(), errList, callStats, stateErr.forcedPendingKeys);
  }

  this._commitStructure(scan, now, callStats);
  var before = this._pendingState(now, priority);
  callStats.clipsEligible = before.eligibleCount;
  var budget = this._computeBudget(env, before.eligibleCount, callStats);

  if (before.tasks.length && budget > 0) {
    var attempted = 0;
    for (var i = 0; i < before.tasks.length && attempted < budget; i++) {
      var budgetMs = Number(env.budgetMs !== undefined && env.budgetMs !== null ? env.budgetMs : this.options.budgetMs) || 0;
      if (budgetMs > 0 && attempted > 0 && (Date.now() - syncStarted) >= budgetMs) {
        callStats.budgetExhausted = true;
        break;
      }
      var task = before.tasks[i];
      if (!task.clip.eligible) continue;
      if (task.forced && !this._batch) this._openBatch(now);
      attempted++;
      var err = this._readClipNotes(task, now, callStats);
      if (err) {
        // 失败即作废当前批次；不发布半成品，剩余强制片段留到下一轮/退避后重试
        if (!this._batch) this._openBatch(now);
        this._closeBatch('failed', now, callStats);
        break;
      }
    }
  }

  var after = this._pendingState(now, priority);
  var clipErrors = this._collectClipErrors();
  callStats.clipsPending = after.forcedPendingKeys.length;
  callStats.pollsPending = after.pollDueKeys.length;
  callStats.nextDueAt = after.nextDueAt;
  // 发布门：只看向待强制读取的片段 + 未解决读取错误；普通到期不阻塞
  var complete = after.forcedPendingKeys.length === 0 && clipErrors.length === 0;

  if (!complete) {
    this._finishStats(callStats, syncStarted, now);
    return this._result(false, scoreSyncNoFlags(), clipErrors, callStats, after.forcedPendingKeys);
  }

  if (this._batch) this._closeBatch('completed', now, callStats);
  var flags = this._maybePublish(callStats);

  // 一次性候选键：完整一轮无强制待读/错误后自动清空（不自动重加）
  if (this._hasCandidateKeys()) {
    var consumed = 0;
    for (var ck in this._candidateKeys) {
      if (Object.prototype.hasOwnProperty.call(this._candidateKeys, ck)) consumed++;
    }
    this._candidateKeys = {};
    this._candidateRefreshKeys = {};
    callStats.candidatesConsumed = consumed;
  }

  this._finishStats(callStats, syncStarted, now);
  return this._result(true, flags, [], callStats, []);
};

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    ScoreSync: ScoreSync,
    SCORE_SYNC_DEFAULTS: SCORE_SYNC_DEFAULTS,
    scoreSyncNormalizeNotes: scoreSyncNormalizeNotes,
    scoreSyncNotesSig: scoreSyncNotesSig,
    scoreSyncIdentityNotesSig: scoreSyncIdentityNotesSig,
    scoreSyncStateNotesSig: scoreSyncStateNotesSig,
    scoreSyncNotesUnchanged: scoreSyncNotesUnchanged,
  };
}
