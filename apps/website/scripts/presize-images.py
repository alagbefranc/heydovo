"""Pre-size the website photographs and line drawings (D-066: pre-sized WebP served as static assets).

Photographs: crops follow the focal points chosen for each slot (the owner-approved mockup's
object-position for the first set, docs/design/website/images-v2.md for the second), so the page
needs no CSS crop. Widths are 1x and 2x of the sizes the layout shows (src/lib/photos.ts lists the
same ones).

Drawings (images-v2.md section 2): generated raster line drawings, drawn loose on purpose, as
transparent WebP at 2x the widest size the layout shows. Each is cropped to the drawing and its
colours set to exactly ink #0F0F0F and wayfinding blue #0C76FE (or the dark chapter's #B2B2B2 line
for one drawn on ink); the lines themselves are left as drawn. Not traced to SVG.

From the repo root:
  python3 -I apps/website/scripts/presize-images.py docs/design/website/images apps/website/public/images
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image

SRC, OUT = Path(sys.argv[1]), Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)

# name: (aspect w:h, focal x %, focal y %, widths)
PHOTOS = {
    "saturday-kitchen": ((4, 5), 0.72, 0.50, [264, 528]),
    "market-morning": ((1, 1), 0.50, 0.50, [240, 480]),
    "under-the-sink": ((4, 5), 0.50, 0.30, [248, 496]),
    "down-the-hall": ((3, 2), 0.50, 0.50, [480, 720, 960]),
    "weighing-the-dal": ((4, 5), 0.50, 0.25, [248, 496]),
    "bakery-tray": ((1, 1), 0.15, 0.50, [420, 840]),
}

INK, BLUE, ON_DARK = (0x0F, 0x0F, 0x0F), (0x0C, 0x76, 0xFE), (0xB2, 0xB2, 0xB2)

# name: (widest display size in CSS px, longer side; line colour; output name)
DRAWINGS = {
    "sketch-ask": (120, INK, "sketch-ask"),
    "sketch-price": (120, INK, "sketch-price"),
    "sketch-approve": (120, INK, "sketch-approve"),
    "sketch-trades": (144, INK, "sketch-trades"),
    "sketch-wallet": (176, ON_DARK, "sketch-wallet-dark"),
    "sketch-shopfront": (144, INK, "sketch-shopfront"),
    "sketch-bag": (120, INK, "sketch-bag"),
}
PAD = 0.03  # clear space around the drawing, of its longer side


def presize_photo(name: str, aspect: tuple[int, int], fx: float, fy: float, widths: list[int]) -> None:
    aw, ah = aspect
    im = Image.open(SRC / f"{name}.webp").convert("RGB")
    W, H = im.size
    if W / H > aw / ah:
        cw, ch = round(H * aw / ah), H
    else:
        cw, ch = W, round(W * ah / aw)
    x = round((W - cw) * fx)
    y = round((H - ch) * fy)
    crop = im.crop((x, y, x + cw, y + ch))
    for w in widths:
        h = round(w * ah / aw)
        out = OUT / f"{name}-{w}.webp"
        crop.resize((w, h), Image.LANCZOS).save(out, "WEBP", quality=78, method=6)
        print(f"{out.name}\t{w}x{h}\t{out.stat().st_size // 1024} KB")


def presize_drawing(name: str, display: int, line: tuple[int, int, int], out_name: str) -> None:
    rgba = np.asarray(Image.open(SRC / f"{name}.webp").convert("RGBA")).astype(np.float32)
    r, g, b, a = (rgba[:, :, i] for i in range(4))
    blue = (b > r + 60) & (b > 120)
    layers = {
        "line": Image.fromarray(np.where(blue, 0, a).astype(np.uint8)),
        "blue": Image.fromarray(np.where(blue, a, 0).astype(np.uint8)),
    }
    ys, xs = np.nonzero(a > 16)
    x0, y0, x1, y1 = xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
    side = max(x1 - x0, y1 - y0)
    pad = round(side * PAD)
    longer = side + 2 * pad
    box = (x0 - pad, y0 - pad, x1 + pad, y1 + pad)
    scale = 2 * display / longer
    # Even sizes, so the page's width and height (half the file's) are whole CSS pixels.
    size = (2 * round((box[2] - box[0]) * scale / 2), 2 * round((box[3] - box[1]) * scale / 2))
    small = {}
    for key, layer in layers.items():
        small[key] = np.asarray(layer.crop(box).resize(size, Image.LANCZOS)).astype(np.float32) / 255
    la, ba = small["line"], small["blue"]
    alpha = ba + la * (1 - ba)
    safe = np.where(alpha > 0, alpha, 1)
    rgb = [(BLUE[i] * ba + line[i] * la * (1 - ba)) / safe for i in range(3)]
    out_rgba = np.dstack([*rgb, alpha * 255]).clip(0, 255).round().astype(np.uint8)
    out = OUT / f"{out_name}-{2 * display}.webp"
    Image.fromarray(out_rgba, "RGBA").save(out, "WEBP", lossless=True, quality=100, method=6)
    print(f"{out.name}\t{size[0]}x{size[1]}\t{out.stat().st_size // 1024} KB")


for name, (aspect, fx, fy, widths) in PHOTOS.items():
    presize_photo(name, aspect, fx, fy, widths)
for name, (display, line, out_name) in DRAWINGS.items():
    presize_drawing(name, display, line, out_name)
