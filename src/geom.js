// 纯几何/坐标换算函数，不依赖 DOM，可在 Node 中单独测试。
//
// 坐标系约定：
// - 「A 坐标」= 底片 1（A）的原片像素坐标，也是整个视图的基准坐标系。
// - 「B 坐标」= 底片 2（B）的原片像素坐标。
// - 偏移 (dx, dy)：B 的像素 (0,0) 对齐到 A 坐标的 (dx, dy)，
//   即 A 坐标 (ax, ay) 对应 B 坐标 (ax - dx, ay - dy)。
// - 视图 view = { scale, viewX, viewY }：A 坐标 (viewX, viewY) 显示在画布左上角，
//   屏幕坐标 = (A 坐标 - view) * scale。

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 两图重叠区（A 坐标系下的 {x0,y0,x1,y1}），无重叠返回 null。 */
export function overlapRect(imgA, imgB, dx, dy) {
  if (!imgA || !imgB) return null;
  const x0 = Math.max(0, dx);
  const y0 = Math.max(0, dy);
  const x1 = Math.min(imgA.width, dx + imgB.width);
  const y1 = Math.min(imgA.height, dy + imgB.height);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

/** 屏幕坐标 -> A 坐标（浮点）。 */
export function screenToA(view, sx, sy) {
  return { x: sx / view.scale + view.viewX, y: sy / view.scale + view.viewY };
}

/** A 坐标 -> 屏幕坐标。 */
export function aToScreen(view, ax, ay) {
  return { x: (ax - view.viewX) * view.scale, y: (ay - view.viewY) * view.scale };
}

/** A 坐标 -> 指定底片的原片坐标。plate: 'A' | 'B' */
export function aToPlate(plate, dx, dy, ax, ay) {
  return plate === 'A' ? { x: ax, y: ay } : { x: ax - dx, y: ay - dy };
}

/** 指定底片的原片坐标 -> A 坐标。 */
export function plateToA(plate, dx, dy, px, py) {
  return plate === 'A' ? { x: px, y: py } : { x: px + dx, y: py + dy };
}

/**
 * 把一次拖框（起止屏幕坐标）换算成指定底片原片上的整数像素矩形 {x,y,w,h}。
 * view/dx/dy 必须传入起拖时的快照（“按起拖时看到的底片和视野”）。
 * 结果会被裁剪到底片范围内；完全在片外返回 null。
 */
export function dragRectToPlate(view, plate, dx, dy, sx0, sy0, sx1, sy1, imgW, imgH) {
  const p0 = screenToA(view, sx0, sy0);
  const p1 = screenToA(view, sx1, sy1);
  const ax0 = Math.min(p0.x, p1.x);
  const ay0 = Math.min(p0.y, p1.y);
  const ax1 = Math.max(p0.x, p1.x);
  const ay1 = Math.max(p0.y, p1.y);
  const q0 = aToPlate(plate, dx, dy, ax0, ay0);
  const q1 = aToPlate(plate, dx, dy, ax1, ay1);
  const x0 = clamp(Math.floor(q0.x), 0, imgW);
  const y0 = clamp(Math.floor(q0.y), 0, imgH);
  const x1 = clamp(Math.ceil(q1.x), 0, imgW);
  const y1 = clamp(Math.ceil(q1.y), 0, imgH);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** 标记（原片坐标）换算到 A 坐标系矩形 {x0,y0,x1,y1}。 */
export function markToARect(mark, dx, dy) {
  const p = plateToA(mark.plate, dx, dy, mark.x, mark.y);
  return { x0: p.x, y0: p.y, x1: p.x + mark.w, y1: p.y + mark.h };
}

/** 两矩形求交，空集返回 null。 */
export function intersectRect(r, s) {
  if (!r || !s) return null;
  const x0 = Math.max(r.x0, s.x0);
  const y0 = Math.max(r.y0, s.y0);
  const x1 = Math.min(r.x1, s.x1);
  const y1 = Math.min(r.y1, s.y1);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

/** 标记落在重叠区内的部分（A 坐标），完全在外返回 null（对应“隐藏超出重叠区的部分”）。 */
export function visibleMarkRect(mark, dx, dy, ov) {
  if (!ov) return null;
  return intersectRect(markToARect(mark, dx, dy), ov);
}

/** 以屏幕上某点为锚点缩放视图。 */
export function zoomAt(view, sx, sy, factor, minScale, maxScale) {
  const scale = clamp(view.scale * factor, minScale, maxScale);
  const ax = sx / view.scale + view.viewX;
  const ay = sy / view.scale + view.viewY;
  return { scale, viewX: ax - sx / scale, viewY: ay - sy / scale };
}

/** 让给定 A 坐标矩形居中适配画布。 */
export function fitViewToRect(canvasW, canvasH, rect, margin = 0.92) {
  const w = Math.max(1e-6, rect.x1 - rect.x0);
  const h = Math.max(1e-6, rect.y1 - rect.y0);
  const scale = Math.min(canvasW / w, canvasH / h) * margin;
  const viewX = rect.x0 - (canvasW / scale - w) / 2;
  const viewY = rect.y0 - (canvasH / scale - h) / 2;
  return { scale, viewX, viewY };
}
