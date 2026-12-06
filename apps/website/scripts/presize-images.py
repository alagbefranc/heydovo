"""Pre-size the website's mascot images, channel icons and third-party marks (D-066: pre-sized WebP
served as static assets).

Mascot (D-155): Dovo the dove, generated as felt-plush figures (docs/design/website/mascot/README.md).
The masters in docs/design/website/mascot are the poses cut out of the generated pose sheet, on
transparent backgrounds; each is scaled to twice its declared width (src/lib/photos.ts, MASCOT,
lists the same ones), with even sides so the page's width and height (half the file's) are whole
CSS pixels, as lossy WebP with a lossy alpha (quality 78, alpha 60: no visible change at twice the
size, and about 40 % lighter than a lossless alpha, which the page-speed budget needed). Phones
show each at about twice its file density; wide screens draw the larger ones up to about 1.5 times
the declared width, so there a pixel of the file covers about 0.7 CSS px.

The photographs and line drawings of D-065 to D-071 left the landing page with D-155; their sources
stay in docs/design/website/images, and this script's earlier version (git history) presized them.
One photograph came back, inside the example conversation only (the owner, 2026-12-06): the order
card's picture of a bakery tray (bread, which the example order has; not the counter of plantains
and yams, which D-070 flags as one community's), cropped to the card's shape around the tray and
saved at twice its declared size as lossy WebP (quality 78).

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
  python3 -I apps/website/scripts/presize-images.py docs/design/website/images apps/website/public/images [mascot|photo|icons|marks]
"""
import shutil
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

SRC, OUT = Path(sys.argv[1]), Path(sys.argv[2])
ONLY = sys.argv[3] if len(sys.argv) > 3 else "all"
if ONLY not in ("all", "mascot", "photo", "icons", "marks"):
    raise SystemExit(f"Unknown kind: {ONLY}")
CHANNELS_SRC = SRC.parent / "channels"
BRAND_SRC = SRC.parent / "brand"
MASCOT_SRC = SRC.parent / "mascot"
OUT.mkdir(parents=True, exist_ok=True)

INK, BLUE = (0x0F, 0x0F, 0x0F), (0x0C, 0x76, 0xFE)
WASH = (0xFF, 0xC7, 0xA6)  # apricot, illustrations only (D-071)

# master in docs/design/website/mascot: its declared width in CSS px, half the file's
# (src/lib/photos.ts, MASCOT, lists the same files).
MASCOT = {
    "dovo-wave": 180,
    "dovo-grocer": 150,
    "dovo-trades": 150,
    "dovo-texting": 110,
    "dovo-receipt": 120,
    "dovo-flying": 220,
    "dovo-avatar": 40,
}


def presize_mascot(name: str, display: int) -> None:
    im = Image.open(MASCOT_SRC / f"{name}.webp").convert("RGBA")
    w = 2 * display
    if im.width < w:
        raise SystemExit(f"{name}: the master is {im.width} px wide, less than the {w} px file")
    h = 2 * round(im.height * w / im.width / 2)
    out = OUT / f"{name}-{w}.webp"
    im.resize((w, h), Image.LANCZOS).save(out, "WEBP", quality=78, alpha_quality=60, method=6)
    print(f"{out.name}\t{w}x{h}\t{out.stat().st_size // 1024} KB")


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


# master in docs/design/website/images, served name, declared width and height in CSS px (half the
# file's; src/lib/photos.ts, CHAT_PHOTO), and the crop's left, top and width in the master's pixels
# (its height follows from the declared shape).
CHAT_PHOTO = ("bakery-tray", "chat-bakery", 232, 128, (0, 330, 960))


def presize_photo(
    name: str, out_name: str, width: int, height: int, crop: tuple[int, int, int]
) -> None:
    """Crops the master to the declared shape, then scales it to twice the size."""
    im = Image.open(SRC / f"{name}.webp").convert("RGB")
    left, top, crop_w = crop
    crop_h = round(crop_w * height / width)
    if left + crop_w > im.width or top + crop_h > im.height or crop_w < 2 * width:
        raise SystemExit(f"{name}: the crop leaves the master or is smaller than the file")
    im = im.crop((left, top, left + crop_w, top + crop_h))
    im = im.resize((2 * width, 2 * height), Image.LANCZOS)
    out = OUT / f"{out_name}-{2 * width}.webp"
    im.save(out, "WEBP", quality=78, method=6)
    print(f"{out.name}\t{2 * width}x{2 * height}\t{out.stat().st_size // 1024} KB")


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


if ONLY in ("all", "mascot"):
    for name, display in MASCOT.items():
        presize_mascot(name, display)
if ONLY in ("all", "photo"):
    presize_photo(*CHAT_PHOTO)
if ONLY in ("all", "icons"):
    for name, (out_name, display, cuts) in ICONS.items():
        presize_icon(name, out_name, display, cuts)
if ONLY in ("all", "marks"):
    presize_whatsapp_glyph(*WHATSAPP_GLYPH)
    shutil.copyfile(BRAND_SRC / MUSE_MARK[0], OUT / MUSE_MARK[1])
    print(f"{MUSE_MARK[1]}\tcopied unchanged")
