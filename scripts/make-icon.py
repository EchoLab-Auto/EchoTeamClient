#!/usr/bin/env python3
"""生成 EchoTeam 的应用图标母版（1024×1024 PNG）。

为什么要脚本而不是提交一堆二进制：图标要能被重新生成——改配色、改圆角、
macOS 要求留边距、Android 要求更小的安全区，这些规则散落在四个平台。
这里只画**一张母版**，其余尺寸/格式全部交给 `npx tauri icon` 派生。

设计约定（与 ui-frame 的令牌对齐）：
- 底色取新拟态暗色主题的深灰，让青柠绿（#cdfa4e）成为唯一亮点；
- 主体是一个对话气泡，里面三个点 = "有人在说话"，不绑具体业务；
- 四周留 12% 安全区：macOS 的圆角蒙版和 Android 的自适应裁切都会吃边缘。
"""

from PIL import Image, ImageDraw, ImageFilter
import math
import os

SIZE = 1024
MARGIN = int(SIZE * 0.12)          # 安全区
RADIUS = int(SIZE * 0.225)         # macOS 圆角近似值

BG_TOP = (42, 46, 40)
BG_BOTTOM = (22, 25, 21)
LIME = (205, 250, 78)
LIME_DARK = (160, 205, 40)
INK = (18, 20, 16)


def radial_gradient(size: int) -> Image.Image:
    """从中心向外的柔和径向渐变，模拟新拟态的"光从上方来"。"""
    img = Image.new('RGB', (size, size), BG_BOTTOM)
    px = img.load()
    cx, cy = size / 2, size * 0.42
    max_d = math.hypot(cx, size - cy)
    for y in range(size):
        for x in range(size):
            d = math.hypot(x - cx, y - cy) / max_d
            t = min(1.0, d ** 1.15)
            px[x, y] = tuple(
                int(BG_TOP[i] * (1 - t) + BG_BOTTOM[i] * t) for i in range(3)
            )
    return img


def rounded_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new('L', (size, size), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return mask


def draw_bubble(canvas: Image.Image) -> None:
    """圆角方形对话气泡 + 左下角小尾巴 + 三个圆点。"""
    w, h = canvas.size
    bw = int(w * 0.52)
    bh = int(h * 0.42)
    bx = (w - bw) // 2
    by = int(h * 0.32)

    # 气泡本体：用高分辨率绘制再缩小，边缘才够干净（PIL 的 rounded_rectangle 有锯齿）
    scale = 4
    layer = Image.new('RGBA', (w * scale, h * scale), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle(
        [bx * scale, by * scale, (bx + bw) * scale, (by + bh) * scale],
        radius=int(bw * 0.26) * scale,
        fill=LIME + (255,),
    )
    # 尾巴：一个三角，指向左下，底部被气泡圆角吃掉一部分
    tail = [
        (bx * scale + int(bw * 0.20) * scale, (by + bh) * scale - scale),
        (bx * scale + int(bw * 0.52) * scale, (by + bh) * scale - scale),
        (bx * scale + int(bw * 0.16) * scale, (by + bh + int(bh * 0.30)) * scale),
    ]
    d.polygon(tail, fill=LIME + (255,))
    layer = layer.resize((w, h), Image.LANCZOS)

    # 气泡下方一层很淡的投影，避免"贴纸感"
    shadow = Image.new('RGBA', (w, h), (0, 0, 0, 0))
    shadow.paste((0, 0, 0, 110), (0, 0), layer.split()[3])
    shadow = shadow.filter(ImageFilter.GaussianBlur(int(w * 0.018)))
    canvas.paste(shadow, (0, int(h * 0.022)), shadow)

    canvas.paste(layer, (0, 0), layer)

    # 三个点：中间那个略大，静态图里也能读出"正在输入"
    dot_r = int(bw * 0.072)
    gap = int(bw * 0.175)
    cy = by + bh // 2
    cx = bx + bw // 2
    dd = ImageDraw.Draw(canvas)
    for idx, offset in enumerate((-gap, 0, gap)):
        r = dot_r if idx == 1 else int(dot_r * 0.78)
        dd.ellipse(
            [cx + offset - r, cy - r, cx + offset + r, cy + r],
            fill=INK,
        )


def main() -> None:
    base = radial_gradient(SIZE)
    draw_bubble(base)

    out = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
    out.paste(base, (0, 0), rounded_mask(SIZE, RADIUS))

    # 一圈内侧高光：新拟态的标志性细节，在深色底上提供"凸起"的边缘感
    rim = Image.new('RGBA', (SIZE, SIZE), (0, 0, 0, 0))
    rd = ImageDraw.Draw(rim)
    rd.rounded_rectangle(
        [2, 2, SIZE - 3, SIZE - 3],
        radius=RADIUS,
        outline=(255, 255, 255, 26),
        width=max(2, SIZE // 320),
    )
    out.alpha_composite(rim)

    here = os.path.dirname(os.path.abspath(__file__))
    target = os.path.join(here, 'icon-source.png')
    out.save(target)
    print(f'已生成 {target} ({SIZE}x{SIZE})')


if __name__ == '__main__':
    main()
