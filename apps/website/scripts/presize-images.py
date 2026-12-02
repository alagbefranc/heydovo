"""Pre-size the website photographs and line drawings (D-066: pre-sized WebP served as static assets).

Photographs: crops follow the focal points chosen for each slot (the owner-approved mockup's
object-position for the first set, docs/design/website/images-v2.md for the second), so the page
needs no CSS crop. Widths are 1x and 2x of the sizes the layout shows (src/lib/photos.ts lists the
same ones).

Drawings (images-v2.md section 2): generated raster line drawings, drawn loose on purpose, as
transparent WebP at 2x the widest size the layout shows. Each is cropped to the drawing and its
colours set to exactly ink #0F0F0F and wayfinding blue #0C76FE (or the dark chapter's #B2B2B2 line
for one drawn on ink); the lines themselves are left as drawn. Not traced to SVG.

Channel icons (channels-v1.md section 4, D-071): our hand-drawn big icons from
docs/design/website/channels, as transparent lossless WebP at twice their widest display size,
cropped to a square around the drawing. Each pixel is sorted by hue into ink, wayfinding blue or the
apricot wash and set to exactly that colour, keeping its alpha; the wash is filled in under the ink
line so no light seam shows. A "line" cut keeps the ink only (for the lime pill, where nothing
coloured may sit).

Third-party marks (docs/design/website/brand/README.md): official files, never redrawn or
recoloured. WhatsApp's glyph is the official PNG scaled down: only its alpha (the shape) is
resampled; its one colour is read from the file and kept. Muse's mark is the official SVG, copied
byte for byte.

From the repo root (the third argument, optional, limits the run to one kind):
  python3 -I apps/website/scripts/presize-images.py docs/design/website/images apps/website/public/images [photos|drawings|icons|marks]
"""
import shutil
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

SRC, OUT = Path(sys.argv[1]), Path(sys.argv[2])
ONLY = sys.argv[3] if len(sys.argv) > 3 else "all"
if ONLY not in ("all", "photos", "drawings", "icons", "marks"):
    raise SystemExit(f"Unknown kind: {ONLY}")
CHANNELS_SRC = SRC.parent / "channels"
BRAND_SRC = SRC.parent / "brand"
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
WASH = (0xFF, 0xC7, 0xA6)  # apricot, illustrations only (D-071)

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


# master in docs/design/website/channels: (output name, widest display size in CSS px, the cuts to
# make). The bold cuts (thick marker, few strokes) replaced the first, finer icons after the design
# review: those turned to noise at 32 to 44 px. src/lib/photos.ts lists the same files.
ICONS = {
    "icon-text-bold": ("icon-text", 36, ("full", "line")),
    "icon-call-bold": ("icon-call", 36, ("full",)),
}
ICON_PAD = 0.04  # clear space around the drawing, of its longer side

# WhatsApp's glyph: the widest display size in CSS px (src/lib/photos.ts, MARKS).
WHATSAPP_GLYPH = ("whatsapp/Digital_Glyph_Green_RGB_2026.png", 28, "whatsapp-glyph")
MUSE_MARK = ("muse/app-squiggle.svg", "muse-mark.svg")


def presize_icon(name: str, out_name: str, display: int, cuts: tuple[str, ...]) -> None:
    rgba = np.asarray(Image.open(CHANNELS_SRC / f"{name}.png").convert("RGBA")).astype(np.float32)
    r, g, b, a = (rgba[:, :, i] for i in range(4))
    # Only drawn pixels count: the master's fully transparent pixels carry stray colour.
    drawn = a > 8
    blue = drawn & (b > r + 60) & (b > 120)
    wash = drawn & ~blue & (r > g + 20) & (r > 150)
    line = drawn & ~blue & ~wash
    # The wash under the ink: an opaque line pixel with wash around it has wash beneath it too.
    around = Image.fromarray((wash * 255).astype(np.uint8)).filter(ImageFilter.BoxBlur(10))
    under = line & (a > 128) & (np.asarray(around) > 60)
    wash_level = float(np.median(a[wash])) if wash.any() else 0.0
    layers = {
        "line": np.where(line, a, 0),
        "blue": np.where(blue, a, 0),
        "wash": np.where(wash, a, np.where(under, wash_level, 0)),
    }
    ys, xs = np.nonzero(a > 16)
    x0, y0, x1, y1 = xs.min(), ys.min(), xs.max() + 1, ys.max() + 1
    side = max(x1 - x0, y1 - y0)
    side += 2 * round(side * ICON_PAD)
    cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
    box = (round(cx - side / 2), round(cy - side / 2), round(cx - side / 2) + side, round(cy - side / 2) + side)
    size = (2 * display, 2 * display)
    small = {
        key: np.asarray(
            Image.fromarray(layer.astype(np.uint8)).crop(box).resize(size, Image.LANCZOS)
        ).astype(np.float32)
        / 255
        for key, layer in layers.items()
    }
    for cut in cuts:
        la = small["line"]
        ba = small["blue"] if cut == "full" else np.zeros_like(la)
        wa = small["wash"] if cut == "full" else np.zeros_like(la)
        alpha = 1 - (1 - la) * (1 - ba) * (1 - wa)
        safe = np.where(alpha > 0, alpha, 1)
        rgb = [
            (BLUE[i] * ba + INK[i] * la * (1 - ba) + WASH[i] * wa * (1 - la) * (1 - ba)) / safe
            for i in range(3)
        ]
        out_rgba = np.dstack([*rgb, alpha * 255]).clip(0, 255).round().astype(np.uint8)
        suffix = "" if cut == "full" else f"-{cut}"
        out = OUT / f"{out_name}{suffix}-{2 * display}.webp"
        Image.fromarray(out_rgba, "RGBA").save(out, "WEBP", lossless=True, quality=100, method=6)
        print(f"{out.name}\t{size[0]}x{size[1]}\t{out.stat().st_size // 1024} KB")


def presize_whatsapp_glyph(path: str, display: int, out_name: str) -> None:
    """Scales the official PNG down without touching its colour (Meta's guidelines: scaling only)."""
    rgba = np.asarray(Image.open(BRAND_SRC / path).convert("RGBA"))
    colours = np.unique(rgba[rgba[:, :, 3] > 0][:, :3], axis=0)
    if len(colours) != 1:
        raise SystemExit(f"{path}: expected one flat colour, found {len(colours)}")
    alpha = Image.fromarray(rgba[:, :, 3]).resize((2 * display, 2 * display), Image.LANCZOS)
    a = np.asarray(alpha)
    rgb = np.broadcast_to(colours[0], (*a.shape, 3))
    out = OUT / f"{out_name}-{2 * display}.png"
    Image.fromarray(np.dstack([rgb, a]).astype(np.uint8), "RGBA").save(out, "PNG", optimize=True)
    print(f"{out.name}\t{a.shape[1]}x{a.shape[0]}\t{out.stat().st_size} B")


if ONLY in ("all", "photos"):
    for name, (aspect, fx, fy, widths) in PHOTOS.items():
        presize_photo(name, aspect, fx, fy, widths)
if ONLY in ("all", "drawings"):
    for name, (display, line, out_name) in DRAWINGS.items():
        presize_drawing(name, display, line, out_name)
if ONLY in ("all", "icons"):
    for name, (out_name, display, cuts) in ICONS.items():
        presize_icon(name, out_name, display, cuts)
if ONLY in ("all", "marks"):
    presize_whatsapp_glyph(*WHATSAPP_GLYPH)
    shutil.copyfile(BRAND_SRC / MUSE_MARK[0], OUT / MUSE_MARK[1])
    print(f"{MUSE_MARK[1]}\tcopied unchanged")
