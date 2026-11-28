// geom.js 的单元测试：node tests/geom.test.mjs
import assert from 'node:assert/strict';
import {
  clamp,
  overlapRect,
  screenToA,
  aToScreen,
  aToPlate,
  plateToA,
  dragRectToPlate,
  markToARect,
  intersectRect,
  visibleMarkRect,
  zoomAt,
  fitViewToRect,
} from '../src/geom.js';

const img = (w, h) => ({ width: w, height: h });

// --- overlapRect ---
{
  const ov = overlapRect(img(800, 600), img(800, 600), 13, -8);
  assert.deepEqual(ov, { x0: 13, y0: 0, x1: 800, y1: 592 }, '正 dx 负 dy 的重叠区');
}
{
  const ov = overlapRect(img(800, 600), img(640, 480), -10, 20);
  assert.deepEqual(ov, { x0: 0, y0: 20, x1: 630, y1: 500 }, '负 dx、B 更小的重叠区');
}
assert.equal(overlapRect(img(100, 100), img(100, 100), 100, 0), null, '刚好不重叠');
assert.equal(overlapRect(img(100, 100), img(100, 100), 0, -500), null, '完全错开');
assert.equal(overlapRect(null, img(1, 1), 0, 0), null, '缺图');

// --- 屏幕 <-> A 坐标互逆 ---
{
  const view = { scale: 2.5, viewX: 100, viewY: -40 };
  const a = screenToA(view, 320, 200);
  const s = aToScreen(view, a.x, a.y);
  assert.ok(Math.abs(s.x - 320) < 1e-9 && Math.abs(s.y - 200) < 1e-9, '屏幕/A 坐标互逆');
}

// --- 底片坐标换算 ---
{
  assert.deepEqual(aToPlate('B', 13, -8, 113, 92), { x: 100, y: 100 }, 'A->B 减偏移');
  assert.deepEqual(plateToA('B', 13, -8, 100, 100), { x: 113, y: 92 }, 'B->A 加偏移');
  assert.deepEqual(aToPlate('A', 13, -8, 5, 6), { x: 5, y: 6 }, 'A 片不变');
}

// --- dragRectToPlate：按起拖时视野快照换算 ---
{
  // 1:1 视图，原点在 (0,0)
  const view = { scale: 1, viewX: 0, viewY: 0 };
  const r = dragRectToPlate(view, 'A', 0, 0, 10, 20, 30, 45, 800, 600);
  assert.deepEqual(r, { x: 10, y: 20, w: 20, h: 25 }, 'A 片 1:1 拖框');
}
{
  // 缩放 2 倍、视野左上角在 A(50,50)；反向拖动（右下->左上）也要归一化
  const view = { scale: 2, viewX: 50, viewY: 50 };
  const r = dragRectToPlate(view, 'A', 0, 0, 120, 140, 20, 40, 800, 600);
  assert.deepEqual(r, { x: 60, y: 70, w: 50, h: 50 }, '缩放平移 + 反向拖框');
}
{
  // B 片：dx=13, dy=-8。屏幕上框住 A(113,92)-(123,102) => B 原片 (100,100) 10x10
  const view = { scale: 1, viewX: 0, viewY: 0 };
  const r = dragRectToPlate(view, 'B', 13, -8, 113, 92, 123, 102, 800, 600);
  assert.deepEqual(r, { x: 100, y: 100, w: 10, h: 10 }, 'B 片扣偏移');
}
{
  // 框完全在片外 -> null；部分在外 -> 裁剪到片内
  const view = { scale: 1, viewX: 0, viewY: 0 };
  assert.equal(dragRectToPlate(view, 'A', 0, 0, -50, -50, -10, -10, 800, 600), null, '片外为 null');
  const r = dragRectToPlate(view, 'A', 0, 0, -5, -5, 10, 10, 800, 600);
  assert.deepEqual(r, { x: 0, y: 0, w: 10, h: 10 }, '部分片外被裁剪');
}

// --- 标记随偏移重画 + 重叠区裁剪 ---
{
  const mark = { id: 1, plate: 'B', x: 100, y: 100, w: 20, h: 10 };
  assert.deepEqual(markToARect(mark, 13, -8), { x0: 113, y0: 92, x1: 133, y1: 102 }, 'B 标记换算到 A');
  const ov = overlapRect(img(800, 600), img(800, 600), 13, -8);
  assert.deepEqual(visibleMarkRect(mark, 13, -8, ov), { x0: 113, y0: 92, x1: 133, y1: 102 }, '重叠区内完整可见');
  // 改偏移后同一原片坐标的标记在 A 系中移动
  assert.deepEqual(markToARect(mark, 500, -8), { x0: 600, y0: 92, x1: 620, y1: 102 }, '改偏移后按原片坐标重画');
  // 偏移把标记推出重叠区 -> 不可见，但原坐标仍在
  const ov2 = overlapRect(img(800, 600), img(800, 600), -200, -8);
  assert.equal(visibleMarkRect(mark, -200, -8, ov2), null, '超出重叠区被隐藏');
  // 部分超出 -> 只显示交集
  const ov3 = { x0: 120, y0: 0, x1: 800, y1: 600 };
  assert.deepEqual(visibleMarkRect(mark, 13, -8, ov3), { x0: 120, y0: 92, x1: 133, y1: 102 }, '部分超出只画交集');
}
assert.deepEqual(intersectRect({ x0: 0, y0: 0, x1: 10, y1: 10 }, { x0: 5, y0: 5, x1: 20, y1: 20 }),
  { x0: 5, y0: 5, x1: 10, y1: 10 }, '矩形求交');

// --- zoomAt 锚点不动 ---
{
  const view = { scale: 1, viewX: 10, viewY: 20 };
  const v2 = zoomAt(view, 200, 150, 1.5, 0.02, 128);
  const before = screenToA(view, 200, 150);
  const after = screenToA(v2, 200, 150);
  assert.ok(Math.abs(before.x - after.x) < 1e-9 && Math.abs(before.y - after.y) < 1e-9, '缩放锚点不动');
  assert.equal(zoomAt(view, 0, 0, 1e9, 0.02, 128).scale, 128, '缩放上限');
  assert.equal(zoomAt(view, 0, 0, 1e-9, 0.02, 128).scale, 0.02, '缩放下限');
}

// --- fitViewToRect 居中 ---
{
  const v = fitViewToRect(1000, 800, { x0: 0, y0: 0, x1: 500, y1: 400 }, 1);
  assert.equal(v.scale, 2, '适配比例');
  const c = screenToA(v, 500, 400);
  assert.ok(Math.abs(c.x - 250) < 1e-9 && Math.abs(c.y - 200) < 1e-9, '矩形居中');
}

// --- clamp ---
assert.equal(clamp(5, 0, 3), 3);
assert.equal(clamp(-5, 0, 3), 0);
assert.equal(clamp(2, 0, 3), 2);

console.log('geom 单元测试全部通过');
