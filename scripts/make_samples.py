#!/usr/bin/env python3
"""生成一对可试用的天文底片样图（纯标准库，无第三方依赖）。

用法: python3 scripts/make_samples.py <输出目录>

输出 plateA.png / plateB.png（800x600 灰度 PNG）。
plateB 相对 plateA 的偏移为 dx=+13, dy=-8（B 的 (0,0) 对齐 A 的 (13,-8)）。
两片差异（对齐后闪视可见）：
  - 新星：只在 B 出现的亮斑，A 坐标 (400, 300)
  - 消失：只在 A 出现的亮斑，A 坐标 (200, 450)
  - 移动：A 坐标 (600,150) -> B 中移到 (612,156)
  - 变星：A 坐标 (150,120) 亮度 A 强 B 弱
"""
import math
import os
import random
import struct
import sys
import zlib

W, H = 800, 600
DX, DY = 13, -8  # B 相对 A 的偏移


def write_png(path, pix, w, h):
    """8-bit 灰度 PNG，每扫描线前置 filter 字节 0。"""
    raw = b"".join(b"\x00" + bytes(pix[y * w:(y + 1) * w]) for y in range(h))

    def chunk(tag, data):
        c = tag + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)  # 8bit grayscale
    png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
           + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))
    with open(path, "wb") as f:
        f.write(png)


def make_common_stars():
    """公共星表，坐标为「A 坐标系」，范围略超出画幅以覆盖偏移后的边缘。"""
    rng = random.Random(20261128)
    stars = []
    for _ in range(260):
        sx = rng.uniform(-50, W + 50)
        sy = rng.uniform(-50, H + 50)
        flux = rng.uniform(180, 2600)
        sigma = rng.uniform(1.1, 2.0)
        stars.append([sx, sy, flux, sigma])
    return stars


def render(seed, stars, offx, offy, hot_pixels):
    """把星表渲染成一张底片。底片像素 (x,y) 采样 A 坐标 (x+offx, y+offy) 处。"""
    rng = random.Random(seed)
    pix = bytearray(W * H)
    # 天空背景：缓变梯度 + 高斯噪声
    for y in range(H):
        row = y * W
        for x in range(W):
            v = 14 + 6 * math.sin((x + offx) / W * math.pi) * math.cos((y + offy) / H * math.pi)
            v += rng.gauss(0, 2.2)
            pix[row + x] = max(0, min(255, int(v)))
    # 高斯轮廓恒星
    for (sx, sy, flux, sigma) in stars:
        px, py = sx - offx, sy - offy
        r = int(math.ceil(3 * sigma)) + 1
        x0, x1 = int(px) - r, int(px) + r + 1
        y0, y1 = int(py) - r, int(py) + r + 1
        for yy in range(max(0, y0), min(H, y1)):
            for xx in range(max(0, x0), min(W, x1)):
                d2 = (xx + 0.5 - px) ** 2 + (yy + 0.5 - py) ** 2
                add = flux * math.exp(-d2 / (2 * sigma * sigma))
                idx = yy * W + xx
                pix[idx] = max(0, min(255, pix[idx] + int(add)))
    # 热像素
    for _ in range(hot_pixels):
        x = rng.randrange(W)
        y = rng.randrange(H)
        pix[y * W + x] = 255
    return pix


def main():
    out_dir = sys.argv[1] if len(sys.argv) > 1 else "public/samples"
    os.makedirs(out_dir, exist_ok=True)

    common = make_common_stars()

    stars_a = [list(s) for s in common]
    stars_b = [list(s) for s in common]

    # 变星：A 坐标 (150,120)，A 强 B 弱
    stars_a.append([150, 120, 3200, 1.6])
    stars_b.append([150, 120, 700, 1.6])
    # 消失源：只在 A
    stars_a.append([200, 450, 3500, 1.7])
    # 新星：只在 B
    stars_b.append([400, 300, 4200, 1.8])
    # 移动源：A 在 (600,150)，B 移到 (612,156)
    stars_a.append([600, 150, 2800, 1.5])
    stars_b.append([612, 156, 2800, 1.5])

    pix_a = render(seed=101, stars=stars_a, offx=0, offy=0, hot_pixels=25)
    pix_b = render(seed=202, stars=stars_b, offx=DX, offy=DY, hot_pixels=25)

    pa = os.path.join(out_dir, "plateA.png")
    pb = os.path.join(out_dir, "plateB.png")
    write_png(pa, pix_a, W, H)
    write_png(pb, pix_b, W, H)
    print(f"已生成 {pa} 与 {pb}")
    print(f"对齐偏移：dx={DX}, dy={DY}")
    print("差异目标（A 坐标）：新星(400,300) 消失(200,450) 移动(600,150)->(612,156) 变星(150,120)")


if __name__ == "__main__":
    main()
