import './style.css';
import {
  clamp,
  overlapRect,
  screenToA,
  dragRectToPlate,
  markToARect,
  visibleMarkRect,
  zoomAt,
  fitViewToRect,
} from './geom.js';

// ---------- DOM ----------
const $ = (id) => document.getElementById(id);
const canvas = $('view');
const ctx = canvas.getContext('2d');
const statusEl = $('status');
const frameBadge = $('frameBadge');
const readoutEl = $('readout');
const fileA = $('fileA');
const fileB = $('fileB');
const btnLoad = $('btnLoad');
const btnSample = $('btnSample');
const dxInput = $('dx');
const dyInput = $('dy');
const btnBlink = $('btnBlink');
const btnShowA = $('btnShowA');
const btnShowB = $('btnShowB');
const blinkMsInput = $('blinkMs');
const zoomLabel = $('zoomLabel');
const btnZoomIn = $('btnZoomIn');
const btnZoomOut = $('btnZoomOut');
const btnFit = $('btnFit');
const btnClearMarks = $('btnClearMarks');
const marksBody = $('marksBody');
const markCount = $('markCount');
const plateNamesEl = $('plateNames');

// ---------- 状态 ----------
const state = {
  imgA: null, imgB: null,       // ImageBitmap
  srcA: null, srcB: null,       // 当前片组的来源描述（{kind:'file'|'sample', side, file|blob}）
  nameA: '', nameB: '',
  dx: 0, dy: 0,                 // B 相对 A 的整数像素偏移
  scale: 1, viewX: 0, viewY: 0, // 共用缩放与平移（A 坐标系）
  canvasW: 0, canvasH: 0,
  frame: 'A',                   // 当前显示的底片
  blinking: true,
  blinkMs: 600,
  marks: [],                    // {id, plate:'A'|'B', x,y,w,h} 原片整数像素
  nextMarkId: 1,
  selectedId: null,
  drag: null,                   // 进行中的拖拽（标记或平移）
  mouse: null,
  spaceDown: false,
};

let loadToken = 0;        // 只应用“最后选的一对”
let pendingPair = null;   // 已就绪、等待拖框结束后切换的新片
let blinkTimer = null;

// ---------- 后台位图资源池 ----------
// 规则：
// - 当前片组（state.imgA/imgB）单独计数，不占后台名额；它们被新请求复用时留在原位。
// - 后台“占名额”的底片合计最多 2 张（BG_LIMIT）：正在解码的、已解码未释放的，
//   以及等待拖框结束才能换上的底片都计入；样片走同一条管线，同样受限。
// - 名额已满时新到的底片在 decodeQueue 中排队（尚未开始解码、不持有位图、不占名额），
//   有名额空出后自动入池开解；因此 bgPool.length 结构性地不会超过 2。
// - 当前片组或仍有效的换片请求需要的位图一律保留；一旦失去用途立即释放，
//   读取失败的位图同样释放。
const BG_LIMIT = 2;
const bgPool = [];        // 占名额的后台条目（decoding/ready）；当前片组位图不进池
const decodeQueue = [];   // 排队等待名额的条目（queued，不占名额、不计入后台张数）
const bmpIds = new WeakMap();
let bmpSeq = 0;
const metrics = { decodeStarted: 0, decodeAborted: 0, decodeFailed: 0, bgPeak: 0 };

function bmpId(bmp) {
  if (!bmp) return null;
  let id = bmpIds.get(bmp);
  if (!id) { id = ++bmpSeq; bmpIds.set(bmp, id); }
  return id;
}

/**
 * 两个底片来源是否同一个文件。
 * - 内置样片：同侧即同片（固定资源，每次下载只换 Blob 实例）。
 * - 用户文件：File 引用相同（未改动的文件框保留同一对象）即同片；
 *   重新经选择器选同一文件会得到新 File 实例，再用 name/size/lastModified 兜底。
 */
function sameSource(s1, s2) {
  if (!s1 || !s2 || s1.kind !== s2.kind || s1.side !== s2.side) return false;
  if (s1.kind === 'sample') return true;
  const f1 = s1.file;
  const f2 = s2.file;
  if (f1 === f2) return true;
  return f1.name === f2.name && f1.size === f2.size && f1.lastModified === f2.lastModified;
}

/** 后台条目计数（解码中/排队/已就绪，含等待拖框结束才能换上的底片）。 */
function bgCount() { return bgPool.length; }

function noteBgPeak() {
  if (bgPool.length > metrics.bgPeak) {
    metrics.bgPeak = bgPool.length;
    if (bgPool.length > BG_LIMIT) {
      metrics.violations = (metrics.violations || 0) + 1;
      metrics.lastViolation = `后台底片 ${bgPool.length} 张超过上限 ${BG_LIMIT}`;
    }
  }
}

/**
 * 失去用途的后台条目立即清理：占用名额的从池中移除并关闭/中止，排队的从队列移除。
 * 当前片组正在使用的位图不在池中，不会被这里关闭。
 * 排队条目被取消时不 reject——它的 promise 只可能被“已失效的旧请求”等待，
 * 让其永不结算即可；若 reject 会经 Promise.all 误触发最新请求的失败分支。
 */
function pruneEntry(en) {
  const i = bgPool.indexOf(en);
  if (i >= 0) bgPool.splice(i, 1);
  const qi = decodeQueue.indexOf(en);
  if (qi >= 0) decodeQueue.splice(qi, 1);
  if (en.state === 'ready') {
    closeBmp(en.bmp);
  } else if (en.state === 'decoding' && en.abort) {
    try { en.abort.abort(); } catch { /* 忽略 */ }
  } else if (en.state === 'queued') {
    en.state = 'cancelled'; // 从未开始解码、不持有位图；promise 故意不结算
  }
}

/**
 * 清理不再被有效换片请求引用、也不是等待中片组的后台条目（含占用名额者与排队者）。
 * keep：当前请求正在持有的条目（复用认领或新建的都算），一律保留。
 */
function pruneRefs(token, keep = []) {
  for (const en of [...bgPool, ...decodeQueue]) {
    const heldByPending = !!pendingPair && pendingPair.entries.includes(en);
    if (keep.includes(en) || heldByPending) continue;
    if (en.refToken !== token) pruneEntry(en);
  }
}

/** 把排队中的条目按后台名额上限（2）移入池中并开始解码。 */
function pumpDecodeQueue() {
  while (decodeQueue.length && bgPool.length < BG_LIMIT) {
    const en = decodeQueue.shift();
    if (en.state !== 'queued') continue;
    if (en.refToken !== loadToken && !(pendingPair && pendingPair.entries.includes(en))) {
      pruneEntry(en);
      continue;
    }
    bgPool.push(en); // 入池即占名额，此后 bgPool.length 永远不超过 BG_LIMIT
    noteBgPeak();
    startDecode(en);
  }
}

function startDecode(en) {
  en.state = 'decoding';
  en.abort = new AbortController();
  metrics.decodeStarted += 1;
  createImageBitmap(en.blob, { signal: en.abort.signal }).then(
    (bmp) => {
      if (en.refToken !== loadToken && !(pendingPair && pendingPair.entries.includes(en))) {
        closeBmp(bmp); // 解码期间已失去用途
        pruneEntry(en);
        pumpDecodeQueue();
        return;
      }
      if (!bmp.width || !bmp.height) {
        closeBmp(bmp);
        metrics.decodeFailed += 1;
        en.state = 'failed';
        en.error = `「${en.label}」尺寸无效`;
        en.reject(new Error(en.error));
        pruneEntry(en);
        pumpDecodeQueue();
        return;
      }
      en.bmp = bmp;
      en.state = 'ready';
      en.resolve(en);
      noteBgPeak();
    },
    (err) => {
      const aborted = err && (err.name === 'AbortError' || err.code === 20);
      if (aborted) metrics.decodeAborted += 1;
      else metrics.decodeFailed += 1;
      en.state = 'failed';
      en.error = aborted ? '已取消' : `「${en.label}」解码失败（文件损坏或不是有效的 PNG）`;
      pruneEntry(en);
      pumpDecodeQueue();
      if (!aborted) en.reject(new Error(en.error));
    },
  );
}

/**
 * 新建一个后台底片条目。
 * 名额未满：入池（占名额）立即解码；已满：进入独立队列等待，不占名额、不计入后台张数，
 * 待其它条目释放名额后由 pumpDecodeQueue 自动移入开解。
 */
function createEntry(source, label, token) {
  const en = {
    source, label, refToken: token,
    state: 'queued', blob: source.kind === 'file' ? source.file : source.blob,
    abort: null, bmp: null, resolve: null, reject: null,
  };
  en.promise = new Promise((resolve, reject) => { en.resolve = resolve; en.reject = reject; });
  if (bgPool.length < BG_LIMIT) {
    bgPool.push(en);
    noteBgPeak();
    startDecode(en);
  } else {
    decodeQueue.push(en); // 排队不占名额
  }
  return en;
}

/** 在后台池或排队队列中找可复用的同来源底片（正在解码/排队/就绪的都可直接接续）。 */
function findPoolEntry(source) {
  const hit = (en) => en.state !== 'failed' && en.state !== 'cancelled' && sameSource(en.source, source);
  return bgPool.find(hit) || decodeQueue.find(hit) || null;
}

// ---------- 工具 ----------
function setStatus(msg, isError = false) {
  statusEl.textContent = msg;
  statusEl.classList.toggle('error', isError);
}

function closeBmp(bmp) {
  try { bmp && bmp.close && bmp.close(); } catch { /* 忽略 */ }
}

function currentView() {
  return { scale: state.scale, viewX: state.viewX, viewY: state.viewY };
}

function eventPos(e) {
  const r = canvas.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}

// ---------- 画布尺寸 ----------
function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!w || !h) return;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  state.canvasW = w;
  state.canvasH = h;
}
new ResizeObserver(resizeCanvas).observe(canvas);
resizeCanvas();

// ---------- 视图 ----------
function fitView() {
  const ov = overlapRect(state.imgA, state.imgB, state.dx, state.dy);
  const rect = ov || (state.imgA
    ? { x0: 0, y0: 0, x1: state.imgA.width, y1: state.imgA.height }
    : null);
  if (!rect || !state.canvasW) return;
  Object.assign(state, fitViewToRect(state.canvasW, state.canvasH, rect, 0.92));
}

// ---------- 闪视 ----------
function restartBlink() {
  if (blinkTimer) clearInterval(blinkTimer);
  blinkTimer = setInterval(() => {
    if (state.blinking) state.frame = state.frame === 'A' ? 'B' : 'A';
  }, state.blinkMs);
}
restartBlink();

// ---------- 读片 / 换片 ----------
/** 校验 PNG 类型；真正的解码由资源池统一调度（便于中止与计数）。 */
function assertPng(blob, name) {
  const okType = blob.type === 'image/png' || /\.png$/i.test(name);
  if (!okType) throw new Error(`「${name}」不是 PNG 文件`);
}

/**
 * 开始读取一对新片。读取期间旧片与标记保持可用。
 * 只改一个文件框时，另一张若正在解码、已读好待换或正参与闪视，直接复用，不再解码。
 */
function beginLoad(srcA, srcB, labelA, labelB) {
  const token = ++loadToken; // 使此前在途的读取全部失效：只换到最后选的一对
  setStatus(`读取中：${labelA} 与 ${labelB} …（期间可继续在旧片上标记）`);

  // 先按新 token 建立本请求对两张底片的引用（复用现有条目或新建解码），
  // 再清理旧 token——避免把即将复用的后台底片误释放。
  let slots;
  try {
    slots = [
      resolveSlot('A', srcA, labelA, token),
      resolveSlot('B', srcB, labelB, token),
    ];
  } catch (err) {
    // 同步校验失败也要释放旧 token 遗留的后台底片（本请求未成功建立任何持有）
    pruneRefs(token);
    pumpDecodeQueue();
    setStatus(`读取失败：${err.message}。已保留旧片与标记。`, true);
    return;
  }
  const keep = slots.map((s) => s.entry).filter(Boolean);
  pruneRefs(token, keep); // 只释放本请求不再持有的旧后台底片
  pumpDecodeQueue();

  Promise.all(slots.map((s) => s.promise)).then(
    (entries) => {
      if (token !== loadToken) return; // 已被更新的请求取代；条目清理由 pruneRefs 负责
      pendingPair = {
        token,
        entries,
        bmpA: entries[0] ? entries[0].bmp : state.imgA,
        bmpB: entries[1] ? entries[1].bmp : state.imgB,
        labelA, labelB,
      };
      tryApplyPending();
    },
    (err) => {
      if (token !== loadToken) return;
      // 失败一侧的条目已从池中移除；释放另一侧仍由本请求独占、但不再需要的后台底片
      pruneRefs(token);
      pumpDecodeQueue();
      setStatus(`读取失败：${err.message}。已保留旧片与标记。`, true);
    },
  );
}

/** 为一个片位解析底片来源：当前片组 > 后台池（解码中/已就绪）> 新建解码。 */
function resolveSlot(side, source, label, token) {
  assertPng(source.kind === 'file' ? source.file : source.blob, label);

  // 1) 正参与闪视的当前片组：同文件直接复用，位图原地保留、不进后台池
  const curBmp = side === 'A' ? state.imgA : state.imgB;
  const curSrc = side === 'A' ? state.srcA : state.srcB;
  if (curBmp && curSrc && sameSource(curSrc, source)) {
    return { side, reused: true, promise: Promise.resolve(null), entry: null };
  }

  // 2) 后台池中同来源底片：还在解码就接续等待，已读好待换就直接拿
  const pooled = findPoolEntry(source);
  if (pooled) {
    pooled.refToken = token;
    return { side, reused: true, promise: pooled.promise.then(() => pooled), entry: pooled };
  }

  // 3) 没有可复用底片：新建解码（受后台两张上限约束，必要时排队）
  const en = createEntry(source, label, token);
  return { side, reused: false, promise: en.promise.then(() => en), entry: en };
}

/** 两张都读好且当前没有拖框时才切换。 */
function tryApplyPending() {
  if (!pendingPair) return;
  if (state.drag && state.drag.kind === 'mark') {
    setStatus('新片已就绪，等待当前拖框结束后切换…');
    return;
  }
  const p = pendingPair;
  pendingPair = null;
  if (p.token !== loadToken) {
    // 等待拖框期间被更新的请求取代：只释放“旧 token 自己”的条目。
    // 绝不能按 refToken !== oldToken 清理，否则会误删属于当前 loadToken 的排队/在途底片。
    for (const en of [...bgPool, ...decodeQueue]) {
      if (en.refToken === p.token && !(pendingPair && pendingPair.entries.includes(en))) {
        pruneEntry(en);
      }
    }
    pumpDecodeQueue();
    return;
  }

  // 等待拖框结束才能换上的底片此前一直在后台池计数；应用时移出池。
  // 被复用的当前位图不在池中，移除操作天然跳过它，不会被误关。
  for (const en of p.entries) {
    if (en) {
      const i = bgPool.indexOf(en);
      if (i >= 0) bgPool.splice(i, 1);
    }
  }
  pumpDecodeQueue(); // 腾出名额，排队中的解码可以开始

  const nextA = p.bmpA;
  const nextB = p.bmpB;
  const oldA = state.imgA;
  const oldB = state.imgB;
  state.imgA = nextA;
  state.imgB = nextB;
  state.srcA = p.entries[0] ? p.entries[0].source : state.srcA;
  state.srcB = p.entries[1] ? p.entries[1].source : state.srcB;
  state.nameA = p.labelA;
  state.nameB = p.labelB;
  // 换上线后再释放被顶替的旧位图（复用的位图与新位图是同一对象，不会关到自己）
  if (oldA && oldA !== nextA && oldA !== nextB) closeBmp(oldA);
  if (oldB && oldB !== nextA && oldB !== nextB) closeBmp(oldB);

  state.dx = 0;
  state.dy = 0;
  dxInput.value = '0';
  dyInput.value = '0';
  state.marks = [];
  state.selectedId = null;
  state.nextMarkId = 1;
  renderMarksTable();
  updatePlateLabels();
  fitView();
  setStatus(`已切换到新片（${p.labelA} / ${p.labelB}），旧标记已清空。`);
}

btnLoad.addEventListener('click', () => {
  const fa = fileA.files[0];
  const fb = fileB.files[0];
  if (!fa || !fb) {
    setStatus('请先在「底片 A」「底片 B」中各选一张 PNG，再点载入。', true);
    return;
  }
  beginLoad(
    { kind: 'file', side: 'A', file: fa },
    { kind: 'file', side: 'B', file: fb },
    fa.name, fb.name,
  );
});

btnSample.addEventListener('click', async () => {
  const token = loadToken; // 占位记录；下载完成后 beginLoad 统一发新 token 作废旧请求
  setStatus('下载样片中…');
  try {
    const [ra, rb] = await Promise.all([
      fetch('samples/plateA.png'),
      fetch('samples/plateB.png'),
    ]);
    if (!ra.ok || !rb.ok) throw new Error('样片下载失败（HTTP 错误）');
    const [ba, bb] = await Promise.all([ra.blob(), rb.blob()]);
    if (token !== loadToken) return;
    beginLoad(
      { kind: 'sample', side: 'A', blob: ba },
      { kind: 'sample', side: 'B', blob: bb },
      '样片A.png', '样片B.png',
    );
  } catch (err) {
    if (token !== loadToken) return;
    setStatus(`样片读取失败：${err.message}。已保留旧片与标记。`, true);
  }
});

// 自测/核对用：暴露后台资源池与解码计数（不影响页面功能；用 getter 便于跨 E2E 序列化取值）
window.__blinkDebug = {
  metrics,
  get bgPool() {
    return bgPool.map((en) => ({
      state: en.state, side: en.source.side, label: en.label,
      bmpId: bmpId(en.bmp), queued: decodeQueue.includes(en),
    }));
  },
  get bgCount() { return bgPool.length; }, // 占名额的后台张数（结构性 ≤ BG_LIMIT）
  get queuedCount() { return decodeQueue.length; }, // 排队等待、尚未占名额的张数
  get queuePool() {
    return decodeQueue.map((en) => ({ state: en.state, side: en.source.side, label: en.label }));
  },
  get currentIds() { return { A: bmpId(state.imgA), B: bmpId(state.imgB) }; },
  get currentSources() {
    return {
      A: state.srcA ? (state.srcA.kind === 'sample' ? 'sample:A' : state.srcA.file.name) : null,
      B: state.srcB ? (state.srcB.kind === 'sample' ? 'sample:B' : state.srcB.file.name) : null,
    };
  },
  get pending() { return !!pendingPair; },
  BG_LIMIT,
};

// ---------- 偏移 ----------
function onOffsetChange() {
  let nx = parseInt(dxInput.value, 10);
  let ny = parseInt(dyInput.value, 10);
  if (!Number.isFinite(nx)) nx = state.dx;
  if (!Number.isFinite(ny)) ny = state.dy;
  nx = clamp(nx, -99999, 99999);
  ny = clamp(ny, -99999, 99999);
  state.dx = nx;
  state.dy = ny;
  dxInput.value = String(nx);
  dyInput.value = String(ny);
  renderMarksTable(); // “可见”列随重叠区变化
}
dxInput.addEventListener('change', onOffsetChange);
dyInput.addEventListener('change', onOffsetChange);

// ---------- 工具栏 ----------
btnBlink.addEventListener('click', () => {
  state.blinking = !state.blinking;
  btnBlink.textContent = state.blinking ? '暂停闪视' : '继续闪视';
});
btnShowA.addEventListener('click', () => { pauseBlink(); state.frame = 'A'; });
btnShowB.addEventListener('click', () => { pauseBlink(); state.frame = 'B'; });

function pauseBlink() {
  state.blinking = false;
  btnBlink.textContent = '继续闪视';
}

blinkMsInput.addEventListener('change', () => {
  let ms = parseInt(blinkMsInput.value, 10);
  if (!Number.isFinite(ms)) ms = 600;
  ms = clamp(ms, 100, 5000);
  state.blinkMs = ms;
  blinkMsInput.value = String(ms);
  restartBlink();
});

btnZoomIn.addEventListener('click', () => {
  Object.assign(state, zoomAt(currentView(), state.canvasW / 2, state.canvasH / 2, 1.25, 0.02, 128));
});
btnZoomOut.addEventListener('click', () => {
  Object.assign(state, zoomAt(currentView(), state.canvasW / 2, state.canvasH / 2, 0.8, 0.02, 128));
});
btnFit.addEventListener('click', fitView);
btnClearMarks.addEventListener('click', () => {
  state.marks = [];
  state.selectedId = null;
  renderMarksTable();
  setStatus('已清空全部标记。');
});

// ---------- 指针交互 ----------
canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('pointerdown', (e) => {
  const pos = eventPos(e);
  if (e.button === 1 || e.button === 2 || (e.button === 0 && state.spaceDown)) {
    // 平移：中键 / 右键 / 空格+左键
    state.drag = {
      kind: 'pan',
      sx: pos.x, sy: pos.y,
      viewX: state.viewX, viewY: state.viewY, scale: state.scale,
    };
  } else if (e.button === 0) {
    if (!state.imgA || !state.imgB) return;
    // 标记：记录起拖时看到的底片与视野快照
    state.drag = {
      kind: 'mark',
      sx0: pos.x, sy0: pos.y, sx1: pos.x, sy1: pos.y,
      view: currentView(),
      dx: state.dx, dy: state.dy,
      plate: state.frame,
    };
  } else {
    return;
  }
  canvas.setPointerCapture(e.pointerId);
  e.preventDefault();
});

canvas.addEventListener('pointermove', (e) => {
  const pos = eventPos(e);
  state.mouse = pos;
  const d = state.drag;
  if (!d) return;
  if (d.kind === 'pan') {
    state.viewX = d.viewX - (pos.x - d.sx) / d.scale;
    state.viewY = d.viewY - (pos.y - d.sy) / d.scale;
  } else {
    d.sx1 = pos.x;
    d.sy1 = pos.y;
  }
});

function endDrag(e, cancelled = false) {
  const d = state.drag;
  if (!d) return;
  state.drag = null;
  if (d.kind === 'mark' && !cancelled) {
    const pos = eventPos(e);
    d.sx1 = pos.x;
    d.sy1 = pos.y;
    if (Math.hypot(d.sx1 - d.sx0, d.sy1 - d.sy0) >= 3) {
      const img = d.plate === 'A' ? state.imgA : state.imgB;
      // 用起拖时的视野与偏移快照换算原片坐标
      const rect = dragRectToPlate(
        d.view, d.plate, d.dx, d.dy,
        d.sx0, d.sy0, d.sx1, d.sy1,
        img.width, img.height,
      );
      if (rect) {
        const mark = { id: state.nextMarkId++, plate: d.plate, ...rect };
        state.marks.push(mark);
        state.selectedId = mark.id;
        renderMarksTable();
        setStatus(`已记录标记 #${mark.id}：底片 ${mark.plate}，原片坐标 x=${rect.x} y=${rect.y}，宽 ${rect.w} 高 ${rect.h}。`);
      }
    }
  }
  tryApplyPending(); // 拖框结束，若有等待中的新片现在切换
}
canvas.addEventListener('pointerup', (e) => endDrag(e));
canvas.addEventListener('pointercancel', (e) => endDrag(e, true));

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const pos = eventPos(e);
  const factor = Math.exp(-e.deltaY * 0.0015);
  Object.assign(state, zoomAt(currentView(), pos.x, pos.y, factor, 0.02, 128));
}, { passive: false });

function isFormTarget(t) {
  return t && (t.tagName === 'INPUT' || t.tagName === 'BUTTON' || t.tagName === 'TEXTAREA');
}
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && !isFormTarget(e.target)) {
    state.spaceDown = true;
    canvas.classList.add('panning');
    e.preventDefault();
  }
});
window.addEventListener('keyup', (e) => {
  if (e.code === 'Space') {
    state.spaceDown = false;
    canvas.classList.remove('panning');
  }
});

// ---------- 标记表 ----------
function renderMarksTable() {
  const ov = overlapRect(state.imgA, state.imgB, state.dx, state.dy);
  marksBody.innerHTML = '';
  for (const m of state.marks) {
    const tr = document.createElement('tr');
    if (m.id === state.selectedId) tr.classList.add('selected');
    const visible = !!visibleMarkRect(m, state.dx, state.dy, ov);
    const cells = [
      `#${m.id}`,
      m.plate,
      String(m.x), String(m.y), String(m.w), String(m.h),
      visible ? '✓' : '—（超出重叠区）',
    ];
    for (const text of cells) {
      const td = document.createElement('td');
      td.textContent = text;
      if (text === 'A' || text === 'B') td.className = `plate-${text}`;
      tr.appendChild(td);
    }
    const tdAct = document.createElement('td');
    const btnLocate = document.createElement('button');
    btnLocate.textContent = '定位';
    btnLocate.title = '把视图居中到该标记';
    btnLocate.addEventListener('click', (ev) => { ev.stopPropagation(); locateMark(m); });
    const btnDel = document.createElement('button');
    btnDel.textContent = '删除';
    btnDel.addEventListener('click', (ev) => {
      ev.stopPropagation();
      state.marks = state.marks.filter((k) => k.id !== m.id);
      if (state.selectedId === m.id) state.selectedId = null;
      renderMarksTable();
    });
    tdAct.appendChild(btnLocate);
    tdAct.appendChild(btnDel);
    tr.appendChild(tdAct);
    tr.addEventListener('click', () => {
      state.selectedId = m.id;
      renderMarksTable();
    });
    marksBody.appendChild(tr);
  }
  markCount.textContent = String(state.marks.length);
}

function locateMark(m) {
  state.selectedId = m.id;
  const r = markToARect(m, state.dx, state.dy);
  const cx = (r.x0 + r.x1) / 2;
  const cy = (r.y0 + r.y1) / 2;
  const scale = clamp(
    Math.min(state.canvasW / (m.w * 6), state.canvasH / (m.h * 6)),
    0.5, 32,
  );
  state.scale = scale;
  state.viewX = cx - state.canvasW / 2 / scale;
  state.viewY = cy - state.canvasH / 2 / scale;
  renderMarksTable();
}

function updatePlateLabels() {
  plateNamesEl.textContent = state.imgA
    ? `A：${state.nameA}（${state.imgA.width}×${state.imgA.height}） ｜ B：${state.nameB}（${state.imgB.width}×${state.imgB.height}）`
    : '尚未载入底片';
}
updatePlateLabels();

// ---------- 绘制 ----------
function drawCenteredText(text) {
  ctx.fillStyle = '#8a93a6';
  ctx.font = '15px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, state.canvasW / 2, state.canvasH / 2);
}

function drawMarks(ov) {
  for (const m of state.marks) {
    const r = visibleMarkRect(m, state.dx, state.dy, ov); // 隐藏超出重叠区的部分
    if (!r) continue;
    const sx = (r.x0 - state.viewX) * state.scale;
    const sy = (r.y0 - state.viewY) * state.scale;
    const sw = (r.x1 - r.x0) * state.scale;
    const sh = (r.y1 - r.y0) * state.scale;
    const selected = m.id === state.selectedId;
    ctx.strokeStyle = m.plate === 'A' ? '#3fe07a' : '#ffab3d';
    ctx.lineWidth = selected ? 3 : 1.5;
    ctx.strokeRect(sx, sy, sw, sh);
    ctx.fillStyle = ctx.strokeStyle;
    ctx.font = '12px system-ui, sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillText(`#${m.id}${m.plate}`, sx + 2, sy - 2);
  }
}

function drawDragRect(ov) {
  const d = state.drag;
  if (!d || d.kind !== 'mark') return;
  const sox = (ov.x0 - state.viewX) * state.scale;
  const soy = (ov.y0 - state.viewY) * state.scale;
  const sow = (ov.x1 - ov.x0) * state.scale;
  const soh = (ov.y1 - ov.y0) * state.scale;
  ctx.save();
  ctx.beginPath();
  ctx.rect(sox, soy, sow, soh);
  ctx.clip();
  const x = Math.min(d.sx0, d.sx1);
  const y = Math.min(d.sy0, d.sy1);
  const w = Math.abs(d.sx1 - d.sx0);
  const h = Math.abs(d.sy1 - d.sy0);
  ctx.strokeStyle = d.plate === 'A' ? '#3fe07a' : '#ffab3d';
  ctx.lineWidth = 1.5;
  ctx.setLineDash([5, 4]);
  ctx.strokeRect(x, y, w, h);
  ctx.setLineDash([]);
  ctx.fillStyle = ctx.strokeStyle;
  ctx.font = '12px system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'bottom';
  ctx.fillText(`→ 底片${d.plate}`, x + 3, y - 3);
  ctx.restore();
}

let lastBadgeText = '';
let lastReadoutText = '';
let lastZoomText = '';

function updateHud() {
  const badgeText = state.imgA ? `底片 ${state.frame}` : '—';
  if (badgeText !== lastBadgeText) {
    lastBadgeText = badgeText;
    frameBadge.textContent = badgeText;
    frameBadge.className = `badge badge-${state.frame}`;
  }
  const zoomText = `${Math.round(state.scale * 100)}%`;
  if (zoomText !== lastZoomText) {
    lastZoomText = zoomText;
    zoomLabel.textContent = zoomText;
  }
  let text = '光标：—';
  if (state.mouse && state.imgA && state.imgB) {
    const a = screenToA(currentView(), state.mouse.x, state.mouse.y);
    const ax = Math.floor(a.x);
    const ay = Math.floor(a.y);
    const bx = ax - state.dx;
    const by = ay - state.dy;
    const inA = ax >= 0 && ay >= 0 && ax < state.imgA.width && ay < state.imgA.height;
    const inB = bx >= 0 && by >= 0 && bx < state.imgB.width && by < state.imgB.height;
    text = `光标原片坐标 → A：${inA ? `${ax}, ${ay}` : '—'} ｜ B：${inB ? `${bx}, ${by}` : '—'}（偏移 dx=${state.dx}, dy=${state.dy}）`;
  }
  if (text !== lastReadoutText) {
    lastReadoutText = text;
    readoutEl.textContent = text;
  }
}

function render() {
  requestAnimationFrame(render);
  const w = state.canvasW;
  const h = state.canvasH;
  if (!w || !h) return;
  ctx.fillStyle = '#0b0e14';
  ctx.fillRect(0, 0, w, h);

  if (!state.imgA || !state.imgB) {
    drawCenteredText('请载入两张 PNG 底片（可点击右上角「载入样片」试用）');
    updateHud();
    return;
  }

  const ov = overlapRect(state.imgA, state.imgB, state.dx, state.dy);
  if (!ov) {
    drawCenteredText('当前偏移下两图无重叠区域，请调整 dx / dy');
  } else {
    const sox = (ov.x0 - state.viewX) * state.scale;
    const soy = (ov.y0 - state.viewY) * state.scale;
    const sow = (ov.x1 - ov.x0) * state.scale;
    const soh = (ov.y1 - ov.y0) * state.scale;

    // 只在重叠区内交替显示
    ctx.save();
    ctx.beginPath();
    ctx.rect(sox, soy, sow, soh);
    ctx.clip();
    const img = state.frame === 'A' ? state.imgA : state.imgB;
    const ox = state.frame === 'A' ? 0 : state.dx;
    const oy = state.frame === 'A' ? 0 : state.dy;
    ctx.imageSmoothingEnabled = state.scale < 1;
    ctx.drawImage(
      img,
      (ox - state.viewX) * state.scale,
      (oy - state.viewY) * state.scale,
      img.width * state.scale,
      img.height * state.scale,
    );
    ctx.restore();

    ctx.strokeStyle = 'rgba(120,140,180,.35)';
    ctx.lineWidth = 1;
    ctx.strokeRect(sox + 0.5, soy + 0.5, Math.max(0, sow - 1), Math.max(0, soh - 1));

    drawMarks(ov);
    drawDragRect(ov);
  }
  updateHud();
}
requestAnimationFrame(render);
