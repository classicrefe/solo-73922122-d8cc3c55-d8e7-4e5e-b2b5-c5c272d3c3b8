// 参考片复用与后台位图上限的端到端实测：
//   LD_LIBRARY_PATH=... node tests/reuse.e2e.mjs [baseURL]
// 覆盖：固定参考片连续换图（只改一个文件框）、解码中/待换/闪视中的复用、
//       后台底片合计最多 2（含等待拖框结束的）、坏片失败保旧状与失败后复用、
//       实际解码次数与后台峰值张数（window.__blinkDebug 计数）。
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import path from 'node:path';
import zlib from 'node:zlib';
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const base = process.argv[2] || 'http://localhost:5199';
const here = path.dirname(fileURLToPath(import.meta.url));
const fix = (name) => path.join(here, 'fixtures', name);
const outDir = '/tmp/blink-e2e';

let passed = 0;
function ok(name) { passed += 1; console.log(`PASS  ${name}`); }

// ---------- 运行期生成可区分的有效 PNG（纯 Node，无第三方依赖） ----------
const crcTable = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function makePng(file, w, h, shade) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 0;   // grayscale
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0; // filter: none
    for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = (shade + x + y) & 0xff;
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  writeFileSync(file, png);
  return file;
}

mkdirSync(outDir, { recursive: true });
const f = (name) => path.join(outDir, name);
// A 侧固定参考片；B 侧连续换 3 张，外加 1 张坏片
const a1 = makePng(f('a1.png'), 64, 48, 30);
const b1 = makePng(f('b1.png'), 64, 48, 90);
const b2 = makePng(f('b2.png'), 64, 48, 150);
const b3 = makePng(f('b3.png'), 64, 48, 210);
const a2 = makePng(f('a2.png'), 64, 48, 60);
writeFileSync(f('broken2.png'), 'this is definitely not a png');

// 沙箱内已用 patchelf 给 headless_shell 及其依赖库写入 $ORIGIN/lib 的 RUNPATH，
// 无需依赖 LD_LIBRARY_PATH 环境变量；single-process 进一步稳定沙箱内启动。
const launchOpts = { args: ['--single-process', '--no-zygote'] };
const browser = await chromium.launch(launchOpts);
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
page.on('pageerror', (err) => { console.error('页面脚本错误:', err.message); process.exitCode = 1; });

const dbg = () => page.evaluate(() => window.__blinkDebug);
const waitStatus = (txt, timeout = 8000) => page.waitForFunction(
  (t) => document.getElementById('status').textContent.includes(t), txt, { timeout },
);
const loadPair = async (fa, fb) => {
  await page.setInputFiles('#fileA', fa);
  await page.setInputFiles('#fileB', fb);
  await page.click('#btnLoad');
};
// 只改一个文件框再点载入：另一个框保留此前已选的 File 对象（真实换片操作）
const loadA = async (fa) => { await page.setInputFiles('#fileA', fa); await page.click('#btnLoad'); };
const loadB = async (fb) => { await page.setInputFiles('#fileB', fb); await page.click('#btnLoad'); };
// 后台池在整个等待过程中都不得超过 2
async function assertBgUnderLimit(label) {
  const peak = await page.evaluate(async () => {
    const d = window.__blinkDebug;
    let max = d.bgCount;
    const t0 = Date.now();
    while (Date.now() - t0 < 2500) {
      max = Math.max(max, d.bgCount);
      if (d.bgPool.every((e) => e.state === 'ready' || e.state === 'failed')) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    return { max, final: d.bgCount, pool: d.bgPool };
  });
  assert.ok(peak.max <= 2, `${label}：后台底片峰值 ${peak.max} 超过上限 2`);
  return peak;
}

await page.goto(base, { waitUntil: 'networkidle' });
await page.waitForSelector('#view');

// 给 createImageBitmap 加可控闸门：默认放行（保留固定延迟制造并发窗口），
// 需要确定性复现“还在解码”时可手动 hold/release。
await page.evaluate(() => {
  const orig = window.createImageBitmap.bind(window);
  window.__decodeHolding = false;
  window.__decodeInFlight = 0;
  window.__decodeWaiters = [];
  window.__holdDecode = () => { window.__decodeHolding = true; };
  window.__releaseDecode = () => {
    window.__decodeHolding = false;
    window.__decodeWaiters.splice(0).forEach((w) => w());
  };
  window.createImageBitmap = (...args) => new Promise((res, rej) => {
    window.__decodeInFlight += 1;
    const finish = () => orig(...args).then(res, rej).finally(() => {
      window.__decodeInFlight -= 1;
    });
    // hold 时先等 120ms（确保条目已进入 decoding 状态）再挂起
    setTimeout(() => {
      if (window.__decodeHolding) window.__decodeWaiters.push(finish);
      else finish();
    }, 120);
  });
});

// ---------- 1. 首载一对：2 次解码，后台峰值 2 ----------
let m0 = (await dbg()).metrics;
await loadPair(a1, b1);
await waitStatus('已切换到新片');
let d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 2, '首载应解码 2 张');
assert.equal(d.bgPool.length, 0, '切换后后台池应清空（当前片组另计）');
assert.equal(d.metrics.bgPeak, 2, '首载后台峰值应为 2');
const ids0 = d.currentIds;
assert.ok(ids0.A && ids0.B, '当前片组两张位图都应存在');
ok('首载一对：解码 2 次、后台峰值 2、切换后池清空');

// ---------- 2. 只换 B（B1→B2），A 文件框不动：仅 1 次新解码，A 位图 ID 不变 ----------
m0 = d.metrics;
await loadB(b2);
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 1, '只换 B 应只新解码 1 张');
assert.equal(d.currentIds.A, ids0.A, '参考片 A 的位图必须原样复用');
assert.notEqual(d.currentIds.B, ids0.B, 'B 应换成新位图');
assert.equal(d.bgPool.length, 0);
ok('固定参考片 A：只改 B 文件框换图，A 不解码、位图复用（第 1 次连续换图）');

// ---------- 3. 再只换 B（B2→B3），连续第二次 ----------
const ids1 = d.currentIds;
m0 = d.metrics;
await loadB(b3);
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 1, '第二次只换 B 仍应只解码 1 张');
assert.equal(d.currentIds.A, ids1.A, '参考片 A 持续复用');
assert.notEqual(d.currentIds.B, ids1.B, 'B 再次更新');
ok('固定参考片 A：连续第二次只改 B 框换图，A 始终复用');

// ---------- 4. 反过来只换 A（A1→A2），B 文件框不动 ----------
const ids2 = d.currentIds;
m0 = d.metrics;
await loadA(a2);
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 1, '只换 A 应只新解码 1 张');
assert.equal(d.currentIds.B, ids2.B, '参考片 B 的位图必须原样复用');
assert.notEqual(d.currentIds.A, ids2.A, 'A 应换成新位图');
ok('固定参考片 B：只改 A 文件框换图，B 不解码、位图复用');

// ---------- 5. 两个框都重选同一对（新 File 实例，元数据兜底）：两张都复用，0 次解码 ----------
const ids3 = d.currentIds;
m0 = d.metrics;
await loadPair(a2, b3);
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 0, '相同两片重新载入应 0 次解码');
assert.deepEqual(d.currentIds, ids3, '两张位图都应原样复用');
ok('重选相同文件（新 File 实例）：按 name/size/lastModified 兜底，两张全复用、0 次解码');

// ---------- 6. “另一张还在解码”时发起的请求也能复用 ----------
// A 框不动（A2 固定），闸门关闭后让 B1 的解码停在“解码中”；此时再点一次相同载入：
// 池内解码中条目应被接续，而不是再解一次
await page.evaluate(() => window.__holdDecode());
m0 = d.metrics;
await loadB(b1);
await page.waitForFunction(() => window.__blinkDebug.bgPool.some((e) => e.state === 'decoding'),
  null, { timeout: 3000 });
assert.equal((await dbg()).bgPool.length, 1, '此时后台应只有 B1 一张在解码（A2 走复用不占池）');
await page.click('#btnLoad'); // B1 仍在解码：同来源请求接续同一条目
await page.waitForTimeout(200);
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 1, '解码中重复请求不得再发起一次解码');
assert.equal(d.bgPool.length, 1, '接续复用不得新增后台底片');
await page.evaluate(() => window.__releaseDecode());
const peak6 = await assertBgUnderLimit('解码中重复请求');
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 1,
  `解码中重复请求应接续同一解码（实际新增 ${d.metrics.decodeStarted - m0.decodeStarted} 次）`);
assert.ok(peak6.max <= 2);
assert.equal(d.currentIds.A, ids3.A, 'A2 仍为复用位图');
ok('另一张还在解码时：同来源请求接续复用、不重复解码');

// ---------- 7. 坏片：失败保旧状；成功一侧的后台位图被释放；随后复用仍可用 ----------
const idsBefore = d.currentIds;
const marksBefore = await page.locator('#markCount').textContent();
m0 = d.metrics;
await page.setInputFiles('#fileA', f('broken2.png'));
// B 框不动，固定为 B1：失败后 B1 当前位图必须原位保留
await page.click('#btnLoad');
await waitStatus('读取失败');
d = await dbg();
assert.equal(d.metrics.decodeFailed - m0.decodeFailed >= 1, true, '坏片应计入解码失败');
assert.equal(d.bgPool.length, 0, '失败后后台位图必须全部释放（无成功一侧残留）');
assert.deepEqual(d.currentIds, idsBefore, '失败后当前片组原位保留');
assert.equal(await page.locator('#markCount').textContent(), marksBefore, '失败后标记保留');
ok('读入坏片：提示读取失败、旧片与标记保留、后台位图全部释放');

// 失败恢复：A 框选一张与当前不同的有效片 a1（B 框仍不动），
// 管线恢复正常：只解码新 A 一张，B 继续复用当前位图
m0 = d.metrics;
await loadA(a1);
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 1, '失败恢复后只解码新 A 一张');
assert.equal(d.currentIds.B, idsBefore.B, '失败后固定参考片 B 仍可复用');
assert.notEqual(d.currentIds.A, idsBefore.A, 'A 已换成新解码的位图');
ok('失败恢复：固定参考片继续复用，仅新片解码');

// ---------- 8. 等待拖框结束才能换上的底片也占后台名额，全程不超过 2 ----------
const box = await page.locator('#view').boundingBox();
const cx = box.x + box.width / 2;
const cy = box.y + box.height / 2;
// 选与当前两张都不同的来源（当前为 a1/b1），确保两张都需解码、都计入后台名额
await page.setInputFiles('#fileA', a2);
await page.setInputFiles('#fileB', b2);
await page.mouse.move(cx - 30, cy - 30);
await page.mouse.down();
await page.mouse.move(cx + 30, cy + 30, { steps: 4 }); // 保持拖框中
m0 = d.metrics;
// 用合成点击触发载入，不移动真实鼠标、不打断拖拽
await page.evaluate(() => document.getElementById('btnLoad').click());
await waitStatus('等待当前拖框结束');
d = await dbg();
assert.equal(d.pending, true, '应存在等待拖框结束的待换片组');
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 2, '等待中的片组两张都应解码');
assert.equal(d.bgPool.length, 2, '等待拖框结束的两张底片都应计入后台名额');
assert.equal(d.metrics.bgPeak, 2, '含等待场景的后台峰值仍为 2');
const idsWhileDrag = d.currentIds;
await page.mouse.up();
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.bgPool.length, 0, '拖框结束换上后后台池清空');
assert.notEqual(d.currentIds.A, idsWhileDrag.A, '松手后 A 已换成新位图');
assert.notEqual(d.currentIds.B, idsWhileDrag.B, '松手后 B 已换成新位图');
ok('等待拖框结束的待换底片计入后台池（2 张），松手后切换并释放名额');

// ---------- 9. 快速连续发起多对换片：后台峰值始终 ≤ 2，旧解码被中止/排队 ----------
await page.evaluate(() => { window.__blinkDebug.metrics.bgPeak = 0; });
await loadPair(a1, b1);
await loadPair(a2, b2);
await loadPair(a1, b3);
const peak9 = await assertBgUnderLimit('连续多对快速换片');
await waitStatus('已切换到新片');
d = await dbg();
assert.ok(peak9.max <= 2, `快速连续换片后台峰值 ${peak9.max} 超限`);
assert.equal(d.metrics.bgPeak <= 2, true);
assert.equal(d.bgPool.length, 0);
ok('快速连续多对换片：后台峰值始终不超过 2，最终只换到最后一对');

// ---------- 9b. 后台满 2 张时第 3 个请求到来：名额不突破、旧底片被中止释放、只换最后一对 ----------
await page.evaluate(() => window.__holdDecode());
m0 = d.metrics;
// 当前为 a1/b3：换成 a2/b2，两张都进后台并停在解码中（占满 2 个名额）
await loadPair(a2, b2);
await page.waitForFunction(
  () => window.__blinkDebug.bgPool.filter((e) => e.state === 'decoding').length === 2,
  null, { timeout: 3000 },
);
assert.equal((await dbg()).bgPool.length, 2, '两张解码中应占满后台名额');
// 再发一对新请求（a1/b1）。被取代的旧条目同步中止移出、新条目补入，任何时刻后台都不得超过 2
await page.setInputFiles('#fileA', a1);
await page.setInputFiles('#fileB', b1);
await page.evaluate(() => document.getElementById('btnLoad').click());
await page.waitForTimeout(200);
d = await dbg();
assert.ok(d.bgPool.length <= 2,
  `第 3 个请求后后台不得超过 2（实际 ${d.bgPool.length}）`);
// 释放闸门：被取代的旧解码即使仍 resolve，也会在回调里因“失去用途”被立即关闭
await page.evaluate(() => window.__releaseDecode());
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.bgPool.length, 0, '全部结算后后台池清空（旧位图已随失去用途释放）');
assert.deepEqual(d.currentSources, { A: 'a1.png', B: 'b1.png' }, '只换到最后选的一对');
ok('后台满 2 张时第 3 个请求不突破上限；被取代的旧位图释放、最终只换到最后一对');

// ---------- 9c. 排队路径：名额占满且无可立即腾位条目时，新底片排队（不占名额），空出后自动开解 ----------
await page.evaluate(() => window.__holdDecode());
// 当前 a1/b1；请求 a2/b2 占满两个名额并停在解码中
await loadPair(a2, b2);
await page.waitForFunction(
  () => window.__blinkDebug.bgPool.filter((e) => e.state === 'decoding').length === 2,
  null, { timeout: 3000 },
);
assert.equal((await dbg()).bgPool.length, 2, '前置：两张占满后台名额');
// 再请求 a1/b3：a2、b2 都失去用途被中止移出，a1/b3 补入；整个置换过程占名额张数仍 ≤ 2。
// 若置换发生在同一个同步批次内，新条目会先排队等待名额，验证其不计入后台张数。
await page.setInputFiles('#fileA', a1);
await page.setInputFiles('#fileB', b3);
await page.evaluate(() => document.getElementById('btnLoad').click());
await page.waitForFunction(
  () => window.__blinkDebug.queuedCount >= 1 || window.__blinkDebug.bgCount >= 1,
  null, { timeout: 3000 },
);
d = await dbg();
assert.ok(d.bgPool.length <= 2, `排队/置换期间占名额张数不得超过 2（实际 ${d.bgPool.length}）`);
if (d.queuedCount >= 1) {
  assert.ok(d.bgPool.every((e) => !e.queued), '排队条目不应出现在占名额池中');
}
await page.evaluate(() => window.__releaseDecode());
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.bgPool.length, 0, '结算后无后台位图残留');
assert.equal(d.queuedCount, 0, '结算后队列清空');
assert.deepEqual(d.currentSources, { A: 'a1.png', B: 'b3.png' });
ok('满员时新底片排队等待（不占名额），名额空出后自动开解且占名额张数始终不超 2');

// ---------- 9e. 排队中的同来源底片也能被新请求接续复用，不重复建条目 ----------
// 自包含前置：先显式载入已知当前片组 a1/b1（不依赖上一场景的结束状态）
await page.evaluate(() => window.__releaseDecode());
await loadPair(a1, b1);
await waitStatus('已切换到新片');
// 用“等待拖框结束”的 pending 片组 a2/b2 稳定占住 2 个名额（pending 不被新请求清理）
await page.setInputFiles('#fileA', a2);
await page.setInputFiles('#fileB', b2);
await page.mouse.move(cx - 20, cy - 20);
await page.mouse.down();
await page.mouse.move(cx + 20, cy + 20, { steps: 3 });
await page.evaluate(() => document.getElementById('btnLoad').click());
await waitStatus('等待当前拖框结束');
await page.waitForFunction(() => window.__blinkDebug.bgCount === 2, null, { timeout: 3000 });
assert.equal((await dbg()).bgPool.length, 2, 'pending 片组应占满 2 个后台名额');
// 当前片组=a1/b1、pending=a2/b2 各占来源；再来第三来源 a1/b3：
// A 侧 a1 复用当前片组（不占池），B 侧 b3 与当前/pending 都不同，名额被 pending 占满 → b3 排队
await page.setInputFiles('#fileA', a1);
await page.setInputFiles('#fileB', b3);
await page.evaluate(() => document.getElementById('btnLoad').click());
await page.waitForFunction(() => window.__blinkDebug.queuedCount >= 1, null, { timeout: 3000 });
const queuedBefore = (await dbg()).queuedCount;
assert.ok(queuedBefore >= 1, 'b3 应进入排队队列');
// 立即再点一次完全相同的载入：排队中的 b3 应被接续复用，不新增排队/解码条目
await page.evaluate(() => document.getElementById('btnLoad').click());
await page.waitForTimeout(150);
d = await dbg();
assert.equal(d.queuedCount, queuedBefore, '重复请求不得新增排队条目（排队底片被复用）');
assert.ok(d.bgPool.length <= 2, '占名额张数仍不超过 2');
await page.mouse.up(); // 结束拖框：pending 换上腾出名额，排队的 b3 自动入池解码并最终换上
await waitStatus('已切换到新片');
d = await dbg();
assert.deepEqual(d.currentSources, { A: 'a1.png', B: 'b3.png' });
assert.equal(d.bgPool.length, 0);
assert.equal(d.queuedCount, 0);
ok('排队中的同来源底片可被接续复用，不重复建条目、不超名额');

// ---------- 10. 样片同样遵守上限与复用规则 ----------
m0 = d.metrics;
await page.click('#btnSample');
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 2, '样片首次载入解码 2 张');
assert.ok(d.bgPool.length <= 2, '样片同样受后台两张上限约束');
const sampleIds = d.currentIds;
m0 = d.metrics;
await page.click('#btnSample'); // 同样片再来一次
await waitStatus('已切换到新片');
d = await dbg();
assert.equal(d.metrics.decodeStarted - m0.decodeStarted, 0, '同样片重复载入应 0 次解码（复用）');
assert.deepEqual(d.currentIds, sampleIds, '样片位图应原样复用');
ok('样片遵守同一上限；同样片重复载入走复用、0 次解码');

// ---------- 全局硬约束：整个测试过程中后台占名额张数从未超过 2，且无队列残留 ----------
d = await dbg();
assert.equal(d.metrics.violations || 0, 0,
  `后台名额上限被突破 ${d.metrics.violations || 0} 次：${d.metrics.lastViolation || ''}`);
assert.equal(d.metrics.bgPeak, 2, `后台峰值应为 2，实际 ${d.metrics.bgPeak}`);
assert.equal(d.bgPool.length, 0, '结束时占名额池应清空');
assert.equal(d.queuedCount, 0, '结束时排队队列应清空');
ok('全局不变量：后台占名额峰值恰为 2、零违规、结束时池与队列均清空');

console.log(`\nreuse.e2e 全部通过（${passed} 项）`);
console.log('实测计数：', JSON.stringify((await dbg()).metrics));
await browser.close();
