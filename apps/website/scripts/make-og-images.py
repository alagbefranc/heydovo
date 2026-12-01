"""Make the 1200 x 630 Open Graph and Twitter card images (research.md §8.2).

The "bakery tray" photograph (a still life, no people; docs/design/website/images-v2.md) on the
right, the headline of the landing page in Funnel Display on the left, on the white dot-grid canvas
with the wordmark. The headline is the page's own copy (src/content/en.tsx and fr.tsx, hero lead
and echo): rerun this when it changes. From the repo root:
  python3 -I apps/website/scripts/make-og-images.py docs/design/website/images packages/ui/fonts apps/website/public/images
"""
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SRC, FONTS, OUT = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
W, H = 1200, 630
PHOTO_W = 520
INK, ECHO, MUTED, DOT, WAYFINDING = "#0F0F0F", "#898989", "#4C4C4C", "#DBDBDB", "#0C76FE"

HEADLINES = {
    "en": ("Text, WhatsApp or call", ["Order from your", "local store", "by text."], ["Book a plumber", "the same way."]),
    "fr": ("Texto, WhatsApp ou appel", ["Commandez à votre", "épicerie de quartier", "par texto."], ["Réservez un plombier", "de la même façon."]),
}


def font(name: str, size: int, weight: bytes) -> ImageFont.FreeTypeFont:
    f = ImageFont.truetype(str(FONTS / name), size)
    f.set_variation_by_name(weight)
    return f


def photo() -> Image.Image:
    im = Image.open(SRC / "bakery-tray.webp").convert("RGB")
    w, h = im.size
    aspect = PHOTO_W / H
    cw, ch = (round(h * aspect), h) if w / h > aspect else (w, round(w / aspect))
    # The tray, the loose roll and the tongs; the window and plant above them.
    x, y = round((w - cw) * 0.10), round((h - ch) * 0.50)
    return im.crop((x, y, x + cw, y + ch)).resize((PHOTO_W, H), Image.LANCZOS)


def card(lang: str) -> Image.Image:
    eyebrow, lead, echo = HEADLINES[lang]
    im = Image.new("RGB", (W, H), "#FFFFFF")
    d = ImageDraw.Draw(im)
    for y in range(12, H, 24):  # the dot grid, 24 px pitch
        for x in range(7, W - PHOTO_W, 24):
            d.ellipse((x - 1, y - 1, x + 1, y + 1), fill=DOT)
    im.paste(photo(), (W - PHOTO_W, 0))
    d.line((W - PHOTO_W, 0, W - PHOTO_W, H), fill=DOT, width=1)

    # Wordmark: three-pill mark and "hey dovo".
    x0, y0 = 64, 60
    for i, (dx, length) in enumerate(((0, 22), (6, 16), (0, 22))):
        d.rounded_rectangle((x0 + dx, y0 + i * 8, x0 + dx + length, y0 + i * 8 + 5), radius=3, fill=INK)
    d.text((x0 + 32, y0 - 6), "hey dovo", font=font("funnel-display-latin.woff2", 30, b"Medium"), fill=INK)

    # Eyebrow with the wayfinding dot.
    label = font("funnel-sans-latin.woff2", 18, b"Medium")
    d.ellipse((64, 177, 72, 185), fill=WAYFINDING)
    d.text((84, 170), eyebrow.upper(), font=label, fill=INK, spacing=0)

    display = font("funnel-display-latin.woff2", 56, b"Medium")
    y = 214
    for line in lead:
        d.text((64, y), line, font=display, fill=INK)
        y += 62
    for line in echo:
        d.text((64, y), line, font=display, fill=ECHO)
        y += 62
    d.text((64, H - 58), "heydovo.com", font=font("funnel-sans-latin.woff2", 20, b"Regular"), fill=MUTED)
    return im


OUT.mkdir(parents=True, exist_ok=True)
for lang in HEADLINES:
    out = OUT / f"og-{lang}.jpg"
    card(lang).save(out, "JPEG", quality=84, optimize=True, progressive=True)
    print(f"{out.name}\t{W}x{H}\t{out.stat().st_size // 1024} KB")
