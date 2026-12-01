"""Pre-size the website photographs (D-066: pre-sized WebP served as static assets).

Crops follow the owner-approved mockup's object-position focal points, so the page needs no CSS
crop. Widths are 1x and 2x of the sizes the layout shows (src/lib/photos.ts lists the same ones).
From the repo root:
  python3 -I apps/website/scripts/presize-images.py docs/design/website/images apps/website/public/images
"""
import sys
from pathlib import Path
from PIL import Image

SRC, OUT = Path(sys.argv[1]), Path(sys.argv[2])
OUT.mkdir(parents=True, exist_ok=True)

# name: (aspect w:h, focal x %, focal y %, widths)
PLAN = {
    "saturday-kitchen": ((4, 5), 0.72, 0.50, [264, 528]),
    "phone-by-the-stove": ((1, 1), 0.40, 0.60, [240, 480]),
    "under-the-sink": ((4, 5), 0.50, 0.30, [248, 496]),
    "at-the-door": ((3, 2), 0.50, 0.50, [480, 720, 960]),
    "on-the-counter": ((1, 1), 0.32, 0.62, [420, 840]),
}

for name, ((aw, ah), fx, fy, widths) in PLAN.items():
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
