/**
 * The pre-sized photographs and line drawings in public/images (D-066), made by
 * scripts/presize-images.py from docs/design/website/images (apps/website/CLAUDE.md, "Images").
 * `width`/`height` are the intrinsic size of the smallest file, so the browser reserves the right
 * box before it loads; test/images.test.ts reads every file and checks them.
 */
export interface Photo {
  src: string;
  srcSet: string;
  width: number;
  height: number;
}

function photo(name: string, widths: readonly number[], aspect: readonly [number, number]): Photo {
  const [first] = widths;
  if (first === undefined) throw new Error(`No widths for ${name}`);
  return {
    src: `/images/${name}-${String(first)}.webp`,
    srcSet: widths.map((w) => `/images/${name}-${String(w)}.webp ${String(w)}w`).join(", "),
    width: first,
    height: Math.round((first * aspect[1]) / aspect[0]),
  };
}

/** Crops and widths as in scripts/presize-images.py (docs/design/website/images-v2.md §1). */
export const PHOTOS = {
  kitchen: photo("saturday-kitchen", [264, 528], [4, 5]),
  market: photo("market-morning", [240, 480], [1, 1]),
  sink: photo("under-the-sink", [248, 496], [4, 5]),
  hall: photo("down-the-hall", [480, 720, 960], [3, 2]),
  dal: photo("weighing-the-dal", [248, 496], [4, 5]),
  bakery: photo("bakery-tray", [420, 840], [1, 1]),
} as const satisfies Record<string, Photo>;

export type PhotoName = keyof typeof PHOTOS;

/**
 * A line drawing (docs/design/website/images-v2.md §2): one transparent WebP at twice its widest
 * display size, so `width`/`height` here (CSS pixels at that size) are half the file's. Decorative.
 */
export interface Drawing {
  src: string;
  width: number;
  height: number;
}

function drawing(file: string, fileWidth: number, fileHeight: number): Drawing {
  return { src: `/images/${file}.webp`, width: fileWidth / 2, height: fileHeight / 2 };
}

export const DRAWINGS = {
  ask: drawing("sketch-ask-240", 184, 240),
  price: drawing("sketch-price-240", 166, 240),
  approve: drawing("sketch-approve-240", 200, 240),
  trades: drawing("sketch-trades-288", 244, 288),
  /** Drawn in the dark chapter's muted line (#B2B2B2), not ink. */
  wallet: drawing("sketch-wallet-dark-352", 352, 216),
  shopfront: drawing("sketch-shopfront-288", 288, 260),
  bag: drawing("sketch-bag-240", 132, 240),
} as const satisfies Record<string, Drawing>;

/**
 * A channel icon or mark (docs/design/website/channels-v1.md, D-071): one file, its `width` and
 * `height` the widest size it is shown at (CSS px; each place sets its own size in CSS).
 */
export interface Icon {
  src: string;
  width: number;
  height: number;
}

/**
 * Our hand-drawn big icons (channels-v1.md §4), in their bold cut (a thick marker, few strokes: the
 * first, finer cut turned to noise at 32 to 44 px): transparent lossless WebP at twice their widest
 * display size (36 px), from docs/design/website/channels by scripts/presize-images.py.
 * `textLine` is the ink-only cut for the lime pill, where nothing coloured may sit.
 */
export const ICONS = {
  text: { src: "/images/icon-text-72.webp", width: 36, height: 36 },
  textLine: { src: "/images/icon-text-line-72.webp", width: 36, height: 36 },
  call: { src: "/images/icon-call-72.webp", width: 36, height: 36 },
} as const satisfies Record<string, Icon>;

/**
 * Third-party marks, official files only, never redrawn or recoloured (docs/design/website/brand
 * README.md, which records their checksums): WhatsApp's glyph is Meta's official PNG scaled to
 * twice its widest display size (its SVG keeps its colour in an internal `<style>`, which a browser
 * applying the static files' CSP would drop); Muse's mark is Meta's official SVG, byte for byte.
 * Each is shown centred in the same icon box as ours and smaller than ours, beside its name, never
 * as the most prominent thing on the page. Each one blocks a production build while shown there
 * without the owner's confirmation of Meta's permission (src/config/launch.ts).
 */
export const MARKS = {
  whatsapp: { src: "/images/whatsapp-glyph-56.png", width: 28, height: 28 },
  muse: { src: "/images/muse-mark.svg", width: 28, height: 28 },
} as const satisfies Record<string, Icon>;
