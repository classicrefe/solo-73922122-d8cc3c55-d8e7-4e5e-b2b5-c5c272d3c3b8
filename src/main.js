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
async function decodePng(blob, name) {
  const okType = blob.type === 'image/png' || /\.png$/i.test(name);
  if (!okType) throw new Error(`「${name}」不是 PNG 文件`);
  let bmp;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    throw new Error(`「${name}」解码失败（文件损坏或不是有效的 PNG）`);
  }
  if (!bmp.width || !bmp.height) throw new Error(`「${name}」尺寸无效`);
  return bmp;
}

/** 开始读取一对新片。读取期间旧片与标记保持可用。 */
function beginLoad(blobA, blobB, labelA, labelB) {
  const token = ++loadToken; // 使此前在途的读取全部失效：只换到最后选的一对
  setStatus(`读取中：${labelA} 与 ${labelB} …（期间可继续在旧片上标记）`);
  Promise.all([decodePng(blobA, labelA), decodePng(blobB, labelB)]).then(
    ([bmpA, bmpB]) => {
      if (token !== loadToken) { closeBmp(bmpA); closeBmp(bmpB); return; }
      pendingPair = { token, bmpA, bmpB, labelA, labelB };
      tryApplyPending();
    },
    (err) => {
      if (token !== loadToken) return;
      setStatus(`读取失败：${err.message}。已保留旧片与标记。`, true);
    },
  );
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
  if (p.token !== loadToken) { closeBmp(p.bmpA); closeBmp(p.bmpB); return; }
  closeBmp(state.imgA);
  closeBmp(state.imgB);
  state.imgA = p.bmpA;
  state.imgB = p.bmpB;
  state.nameA = p.labelA;
  state.nameB = p.labelB;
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
  beginLoad(fa, fb, fa.name, fb.name);
});

btnSample.addEventListener('click', async () => {
  const token = ++loadToken; // 占位：使在途读取失效
  setStatus('下载样片中…');
  try {
    const [ra, rb] = await Promise.all([
      fetch('samples/plateA.png'),
      fetch('samples/plateB.png'),
    ]);
    if (!ra.ok || !rb.ok) throw new Error('样片下载失败（HTTP 错误）');
    const [ba, bb] = await Promise.all([ra.blob(), rb.blob()]);
    if (token !== loadToken) return;
    beginLoad(ba, bb, '样片A.png', '样片B.png');
  } catch (err) {
    if (token !== loadToken) return;
    setStatus(`样片读取失败：${err.message}。已保留旧片与标记。`, true);
  }
});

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
