// 端到端实测：node tests/e2e.mjs [baseURL]
// 需要已启动的 vite dev/preview 服务与可用的 Chromium（playwright）。
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] || 'http://localhost:5199';
const here = path.dirname(fileURLToPath(import.meta.url));
const fix = (name) => path.join(here, 'fixtures', name);

let passed = 0;
function ok(name) {
  passed += 1;
  console.log(`PASS  ${name}`);
}

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on('pageerror', (err) => { console.error('页面脚本错误:', err.message); process.exitCode = 1; });

await page.goto(base, { waitUntil: 'networkidle' });
await page.waitForSelector('#view');

// 1. 载入样片
await page.click('#btnSample');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('已切换到新片'),
  null, { timeout: 10000 },
);
ok('载入样片成功并切换');

// 画布确实画出了内容（不是全背景色）
const nonBg = await page.evaluate(() => {
  const c = document.getElementById('view');
  const ctx = c.getContext('2d');
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i] > 40 || d[i + 1] > 40 || d[i + 2] > 50) n += 1;
  }
  return n;
});
assert.ok(nonBg > 1000, `画布应有大量非背景像素，实际 ${nonBg}`);
ok('画布已绘制底片图像');

// 对齐样片偏移
await page.fill('#dx', '13');
await page.press('#dx', 'Tab');
await page.fill('#dy', '-8');
await page.press('#dy', 'Tab');
ok('填入整数偏移 dx=13, dy=-8');

// 2. 跨帧圈记：暂停闪视，固定在 A 片拖一个框
await page.click('#btnBlink'); // 暂停闪视
await page.click('#btnShowA');
const box = await page.locator('#view').boundingBox();
const cx = box.x + box.width / 2;
const cy = box.y + box.height / 2;
await page.mouse.move(cx - 40, cy - 30);
await page.mouse.down();
await page.mouse.move(cx + 40, cy + 30, { steps: 5 });
await page.mouse.up();
await page.waitForFunction(() => document.getElementById('markCount').textContent === '1');
let rows = await page.locator('#marksBody tr').allTextContents();
assert.ok(rows[0].includes('A'), `第 1 个标记应属底片 A：${rows[0]}`);
ok('在 A 片拖框，标记归属底片 A');

// 切到 B 片再拖一个框 —— 归属应按起拖时看到的底片记为 B
await page.click('#btnShowB');
await page.mouse.move(cx - 100, cy - 80);
await page.mouse.down();
await page.mouse.move(cx - 60, cy - 40, { steps: 5 });
await page.mouse.up();
await page.waitForFunction(() => document.getElementById('markCount').textContent === '2');
rows = await page.locator('#marksBody tr').allTextContents();
assert.ok(rows[1].includes('B'), `第 2 个标记应属底片 B：${rows[1]}`);
ok('在 B 片拖框，标记归属底片 B（按起拖时底片记录）');

// 记录 B 标记的原片坐标，后面验证“改偏移原坐标不变”
const bCells = await page.locator('#marksBody tr').nth(1).locator('td').allTextContents();
const bOrig = { x: bCells[2], y: bCells[3], w: bCells[4], h: bCells[5] };

// 3. 调偏移：把 dx 改大，B 标记被推出重叠区 -> 隐藏，但原坐标仍可查
await page.fill('#dx', '500');
await page.press('#dx', 'Tab');
rows = await page.locator('#marksBody tr').allTextContents();
assert.ok(rows[1].includes('超出重叠区'), `dx=500 时 B 标记应不可见：${rows[1]}`);
const bCells2 = await page.locator('#marksBody tr').nth(1).locator('td').allTextContents();
assert.deepEqual(
  { x: bCells2[2], y: bCells2[3], w: bCells2[4], h: bCells2[5] },
  bOrig,
  '改偏移后原片坐标不变',
);
ok('改偏移后超出重叠区的标记被隐藏、原坐标仍可查');

// 改回偏移，标记恢复可见
await page.fill('#dx', '13');
await page.press('#dx', 'Tab');
rows = await page.locator('#marksBody tr').allTextContents();
assert.ok(rows[1].includes('✓'), `dx 改回 13 后 B 标记应恢复可见：${rows[1]}`);
ok('偏移改回后标记按原片坐标重画并恢复可见');

// 3b. 拖框过程中闪视照常换帧（frameBadge 应在按住拖框时翻转）
await page.click('#btnBlink'); // 恢复闪视
await page.mouse.move(cx, cy);
await page.mouse.down();
const badge0 = await page.locator('#frameBadge').textContent();
let flipped = false;
for (let i = 0; i < 20; i += 1) {
  await page.waitForTimeout(150);
  if ((await page.locator('#frameBadge').textContent()) !== badge0) { flipped = true; break; }
}
await page.mouse.up(); // 未移动，不产生新标记
assert.ok(flipped, '拖框过程中帧应继续交替');
assert.equal(await page.locator('#markCount').textContent(), '2', '未移动的拖框不产生标记');
ok('拖框过程中闪视照常换帧');

// 截图存证（含两条标记与标记表）
await page.screenshot({ path: '/tmp/e2e-marks.png' });

// 4. 换片失败：损坏的 PNG -> 保留旧片与标记
await page.setInputFiles('#fileA', fix('broken.png'));
await page.setInputFiles('#fileB', fix('broken.png'));
await page.click('#btnLoad');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('读取失败'),
  null, { timeout: 5000 },
);
assert.equal(await page.locator('#markCount').textContent(), '2', '失败后标记应保留');
ok('损坏 PNG 读取失败，旧片与标记保留');

// 非 PNG 文件 -> 同样失败并保留
await page.setInputFiles('#fileA', fix('notes.txt'));
await page.setInputFiles('#fileB', fix('notes.txt'));
await page.click('#btnLoad');
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('不是 PNG'),
  null, { timeout: 5000 },
);
assert.equal(await page.locator('#markCount').textContent(), '2', '失败后标记应保留');
ok('非 PNG 文件被拒绝，旧片与标记保留');

// 5. 等拖框结束才切换：按住拖框时触发换片，松手后才切换并清空标记
await page.mouse.move(cx - 20, cy - 20);
await page.mouse.down();
await page.evaluate(() => document.getElementById('btnSample').click());
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('等待当前拖框结束'),
  null, { timeout: 10000 },
);
assert.equal(await page.locator('#markCount').textContent(), '2', '拖框未结束不应切换/清标记');
ok('拖框进行中不换片（新片就绪后等待）');
await page.mouse.up();
await page.waitForFunction(
  () => document.getElementById('status').textContent.includes('已切换到新片'),
  null, { timeout: 5000 },
);
await page.waitForFunction(() => document.getElementById('markCount').textContent === '0');
ok('松手后切换到新片并清空旧标记');

console.log(`\ne2e 全部通过（${passed} 项）`);
await browser.close();
